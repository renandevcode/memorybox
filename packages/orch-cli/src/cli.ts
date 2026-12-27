import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
  ContextCompilerClient,
  acquireDaemonLock,
  daemonStatus,
  PlanSubmissionService,
  buildWatchSnapshot,
  evaluateRepositoryLevel2Gate,
  formatDoctorReportCli,
  formatMorningDigestCli,
  generateMorningDigest,
  inspectRepoPreflight,
  recoverOrchestratorState,
  redactString,
  removeDisposableWorktree,
  resolveGateCatalogAtCommit,
  resolveGateCatalogForRepo,
  resolveMemoryBoxContextConfig,
  runOrchDoctor,
  terminateProcessGroup,
  type CheckerExecutor,
  type DoctorCheckResult,
  type MakerExecutor,
  type ProcessSupervisor,
} from '@memorybox/orch-runtime';
import {
  AgyCheckerAdapter,
  ClaudeMakerAdapter,
  CodexCheckerAdapter,
  FakeAdapter,
  FakeCheckerAdapter,
} from '@memorybox/orch-adapters';
import {
  HttpTelegramBotApiClient,
  TelegramHitlBot,
  type TelegramBotApiClient,
} from '@memorybox/orch-telegram';
import { loadDaemonPolicy } from './daemon-policy.js';
import { DaemonGateSupervisor, runDaemonCommand } from './daemon.js';
import { runOrchEvalCommand } from './eval.js';
import { loadPlanInputFile } from './plan-loader.js';

export interface OrchCliIO {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

export interface RunOrchCliOptions {
  readonly io?: OrchCliIO;
  readonly makerOverride?: MakerExecutor;
  readonly checkerOverride?: CheckerExecutor;
  readonly gateSupervisorOverride?: ProcessSupervisor;
  readonly telegramApiOverride?: TelegramBotApiClient;
  readonly telegramUserIdOverride?: number;
  readonly telegramChatIdOverride?: number;
  readonly watchSignal?: AbortSignal;
  readonly watchMaxFrames?: number;
  readonly nowMs?: () => number;
}

interface ParsedFlags {
  readonly positionals: string[];
  readonly flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  '--db',
  '--home',
  '--plan',
  '--run',
  '--adapter',
  '--checker',
  '--policy',
  '--model',
  '--since',
  '--challenge',
  '--channel',
  '--output-dir',
  '--repo',
  '--socket',
  '--interval',
  '--unit',
]);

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
  if (checkerName === 'agy')
    return { checker: new AgyCheckerAdapter(), allowDirectIntegration: false };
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
  throw new Error(`Unknown checker "${checkerName}". Expected "codex", "agy", "fake", or "none".`);
}

function printHelp(io: OrchCliIO): void {
  io.stdout(
    [
      'Usage: orch <command> [options]',
      '',
      'Commands:',
      '  orch pilot (--estimate | --offline | --live) --output-dir <path>',
      '  orch eval replay --input <artifact.json> --output <candidate.json> [--checker auto|codex|agy]',
      '  orch learn report [--since <iso>] [--output-dir <dir>] [--emit-proposals] [--db <path>] [--home <dir>] [--json]',
      '  orch mcp [--db <path>] [--home <dir>]',
      '  orch council resolve --session <id> --choice <text> --justification <text> [--db <path>]   (TTY only; fora de banda)',
      '  orch lint <plan.json|plan.yaml> [--json]',
      '  orch import <plan.json|plan.yaml> [--db <path>] [--home <dir>] [--json]',
      '  orch daemon start|stop|status|run-foreground|systemd-unit|watchdog-unit|notify-failure [--home <dir>] [--db <path>] [--policy <path>]',
      '  orch doctor [--repo <dir>] [--home <dir>] [--socket <path>] [--json]',
      '  orch run [--plan <plan_id>] [--policy <path>] [--adapter claude|fake] [--checker codex|agy|fake|none] [--db <path>] [--home <dir>] [--json]',
      '  orch watch [--plan <plan_id>] [--interval <ms>] [--once] [--db <path>] [--home <dir>] [--json]',
      '  orch status [--plan <plan_id>] [--short] [--db <path>] [--home <dir>] [--json]',
      '  orch digest [--plan <plan_id>] [--since <iso>] [--db <path>] [--home <dir>] [--json] [--send-telegram]',
      '  orch plan validate <plan.json|plan.yaml> [--json]',
      '  orch plan request-approval <plan.json|plan.yaml> [--db <path>] [--home <dir>] [--json]',
      '  orch plan submit <plan.json|plan.yaml> --challenge <challenge_id> [--db <path>] [--home <dir>] [--json]',
      '  orch spec check <id> --repo <dir> [--db <path>] [--home <dir>] [--json]',
      '  orch resume [<run_id>] [--plan <plan_id>] [--adapter claude|fake] [--checker codex|agy|fake|none] [--db <path>] [--home <dir>] [--json]',
      '  orch cancel <run_id|plan_id> [--db <path>] [--home <dir>] [--json]',
      '',
    ].join('\n'),
  );
}

function lintPlanWithRepoStack(rawPlan: unknown) {
  if (rawPlan !== null && typeof rawPlan === 'object' && !Array.isArray(rawPlan)) {
    const candidate = rawPlan as {
      readonly repo_path?: unknown;
      readonly base_sha?: unknown;
      readonly tasks?: unknown;
    };
    if (typeof candidate.repo_path === 'string' && candidate.repo_path.trim().length > 0) {
      const touchesHint = Array.isArray(candidate.tasks)
        ? candidate.tasks.flatMap((t) =>
            t !== null &&
            typeof t === 'object' &&
            Array.isArray((t as { readonly touches_paths?: unknown }).touches_paths)
              ? (t as { readonly touches_paths: unknown[] }).touches_paths.filter(
                  (p): p is string => typeof p === 'string',
                )
              : [],
          )
        : [];
      const { catalog } =
        typeof candidate.base_sha === 'string' && /^[0-9a-f]{40}$/i.test(candidate.base_sha)
          ? resolveGateCatalogAtCommit(candidate.repo_path, candidate.base_sha, {
              mode: 'planning',
              touchesPathsHint: touchesHint,
            })
          : resolveGateCatalogForRepo(candidate.repo_path, {
              mode: 'planning',
              touchesPathsHint: touchesHint,
            });
      return lintPlanSpec(rawPlan, { catalog });
    }
  }
  return lintPlanSpec(rawPlan);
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
  if (command === 'pilot') {
    const { runPilotCli } = await import('./pilot/cli.js');
    return runPilotCli(argv.slice(1), io);
  }
  if (command === 'mcp') {
    if (process.env.MEMORYBOX_ROLE === 'executor') return 1;
    const { runOrchMcp } = await import('@memorybox/orch-mcp');
    return runOrchMcp(argv.slice(1));
  }
  if (command === 'eval') {
    if (process.env['MEMORYBOX_ROLE'] === 'executor') return 1;
    const checker = options.checkerOverride;
    return runOrchEvalCommand(argv.slice(1), io, checker ? () => checker : undefined);
  }
  let parsed: ParsedFlags;
  try {
    parsed = parseArgs(argv.slice(1));
  } catch (err) {
    io.stderr(`[orch] ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const asJson = getBoolFlag(parsed.flags, '--json');

  try {
    if (command === 'doctor') {
      if (process.env['MEMORYBOX_ROLE'] === 'executor') return 1;
      const { orchestratorHome } = resolvePaths(parsed.flags);
      const repoPath = getStringFlag(parsed.flags, '--repo');
      const socketPath = getStringFlag(parsed.flags, '--socket');
      const baseReport = await runOrchDoctor({
        orchestratorHome,
        socketPath,
      });
      const checks: DoctorCheckResult[] = [...baseReport.checks];
      if (repoPath !== undefined) {
        const repoPreflight = await inspectRepoPreflight(path.resolve(repoPath));
        if (!repoPreflight.exists || !repoPreflight.isGitRepo) {
          checks.push({
            id: 'repo_git',
            status: 'fail',
            message: `Repositório Git inacessível em ${repoPreflight.repoPath}.`,
            remediation: 'Inicialize um repositório Git válido antes de planejar tarefas.',
          });
        } else {
          checks.push(
            repoPreflight.hasHead
              ? {
                  id: 'repo_head',
                  status: 'pass',
                  message: `HEAD presente em ${repoPreflight.repoPath} (${repoPreflight.headSha?.slice(0, 10)}).`,
                }
              : {
                  id: 'repo_head',
                  status: 'fail',
                  message: `Repositório sem commit inicial (HEAD ausente) em ${repoPreflight.repoPath}.`,
                  remediation:
                    repoPreflight.initialCommitProposal?.safeToCommit === false
                      ? `Remova segredos detectados (${repoPreflight.initialCommitProposal.secretSummary ?? 'secrets'}) e crie o commit inicial.`
                      : 'Crie um commit inicial seguro (ou use plan_draft com create_initial_commit: true).',
                },
          );
          if (repoPreflight.hasHead) {
            checks.push(
              repoPreflight.isDirty
                ? {
                    id: 'repo_clean',
                    status: 'warn',
                    message: `Alterações não commitadas detectadas (${repoPreflight.uncommittedChanges.length} arquivo(s)): ${redactString(repoPreflight.uncommittedChanges.slice(0, 5).join(', '))}`,
                    remediation:
                      'Faça commit ou revise as alterações locais antes de aprovar o plano.',
                  }
                : {
                    id: 'repo_clean',
                    status: 'pass',
                    message: 'Árvore de trabalho limpa (zero alterações não commitadas).',
                  },
            );
          }
        }
      }
      const failed = checks.filter((c) => c.status === 'fail');
      const warned = checks.filter((c) => c.status === 'warn');
      const fullReport = {
        ...baseReport,
        ok: failed.length === 0,
        checks,
        summary:
          failed.length === 0
            ? warned.length === 0
              ? `orch doctor OK (${checks.length}/${checks.length} sondas verdes)`
              : `orch doctor OK com ${warned.length} aviso(s) (${checks.length - warned.length} verdes)`
            : `orch doctor FALHOU (${failed.length} erro(s): ${failed.map((f) => f.id).join(', ')})`,
      };
      io.stdout(
        asJson ? `${JSON.stringify(fullReport, null, 2)}\n` : formatDoctorReportCli(fullReport),
      );
      return fullReport.ok ? 0 : 1;
    }

    if (command === 'daemon') {
      if (process.env['MEMORYBOX_ROLE'] === 'executor') return 1;
      return await runDaemonCommand(parsed.positionals[0], {
        ...resolvePaths(parsed.flags),
        policyPath: getStringFlag(parsed.flags, '--policy'),
        watchdog: getBoolFlag(parsed.flags, '--watchdog'),
        unitName: getStringFlag(parsed.flags, '--unit'),
        asJson,
        io,
        overrides: options,
      });
    }

    if (command === 'lint') {
      const filePath = parsed.positionals[0];
      if (filePath === undefined) {
        io.stderr('[orch] Usage: orch lint <plan.json|plan.yaml> [--json]\n');
        return 2;
      }
      const rawPlan = await loadPlanInputFile(filePath);
      const result = lintPlanWithRepoStack(rawPlan);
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
      const lint = lintPlanWithRepoStack(rawPlan);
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

    if (command === 'watch') {
      const { dbPath } = resolvePaths(parsed.flags);
      const planId = getStringFlag(parsed.flags, '--plan');
      const once = getBoolFlag(parsed.flags, '--once');
      const rawInterval = getStringFlag(parsed.flags, '--interval');
      const intervalMs = rawInterval !== undefined ? Number.parseInt(rawInterval, 10) : 1_500;
      if (!Number.isInteger(intervalMs) || intervalMs < 250) {
        io.stderr('[orch] --interval must be an integer >= 250 (milliseconds)\n');
        return 2;
      }

      const controller = new AbortController();
      const onSig = () => controller.abort();
      const signal =
        options.watchSignal !== undefined
          ? AbortSignal.any([controller.signal, options.watchSignal])
          : controller.signal;
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);

      const handle = openOrchestratorDb({ dbPath });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const maxFrames = once ? 1 : (options.watchMaxFrames ?? Number.POSITIVE_INFINITY);
        let frames = 0;
        while (!signal.aborted && frames < maxFrames) {
          const snapshot = buildWatchSnapshot(repo, {
            planId,
            nowMs: options.nowMs?.(),
          });
          if (asJson) {
            io.stdout(`${JSON.stringify(snapshot, null, 2)}\n`);
          } else {
            if (frames > 0 && process.stdout.isTTY && options.io === undefined) {
              io.stdout('\x1bc');
            }
            io.stdout(`${snapshot.text}\n`);
          }
          frames += 1;
          if (frames >= maxFrames || signal.aborted) break;
          await delay(intervalMs, undefined, { signal }).catch((err: unknown) => {
            if (!signal.aborted) throw err;
          });
        }
        return 0;
      } finally {
        process.removeListener('SIGINT', onSig);
        process.removeListener('SIGTERM', onSig);
        handle.close();
      }
    }

    if (command === 'status') {
      const { dbPath } = resolvePaths(parsed.flags);
      const planId = getStringFlag(parsed.flags, '--plan');
      const shortMode = getBoolFlag(parsed.flags, '--short');
      const handle = openOrchestratorDb({ dbPath });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const watch = buildWatchSnapshot(repo, {
          planId,
          nowMs: options.nowMs?.(),
        });

        if (shortMode) {
          if (asJson) {
            io.stdout(`${JSON.stringify(watch, null, 2)}\n`);
          } else {
            io.stdout(`${watch.short_line}\n`);
          }
          return 0;
        }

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
          watch,
          open_integration_intents: openIntents,
          provider_health: providerHealth,
          level2_resolver_gate: evaluateRepositoryLevel2Gate(repo),
        };

        if (asJson) {
          io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          io.stdout(`Orchestrator state (${handle.dbPath}, SQLite ${handle.sqliteVersion})\n`);
          io.stdout(
            `Plans: ${plans.length}, Runs: ${runs.length}, Open Intents: ${openIntents.length}\n`,
          );
          io.stdout(`Level 2: ${payload.level2_resolver_gate.reasons.join(' ')}\n`);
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

    if (command === 'learn') {
      const { runLearnCommand } = await import('./learn.js');
      const { dbPath, orchestratorHome } = resolvePaths(parsed.flags);
      return runLearnCommand({
        subcommand: parsed.positionals[0],
        dbPath,
        orchestratorHome,
        sinceIso: getStringFlag(parsed.flags, '--since'),
        outputDir: getStringFlag(parsed.flags, '--output-dir'),
        emitProposals: getBoolFlag(parsed.flags, '--emit-proposals'),
        asJson,
        io,
      });
    }

    if (command === 'digest') {
      const { dbPath } = resolvePaths(parsed.flags);
      const planId = getStringFlag(parsed.flags, '--plan');
      const sinceIso = getStringFlag(parsed.flags, '--since');
      const sendTelegram = getBoolFlag(parsed.flags, '--send-telegram');
      const handle = openOrchestratorDb({ dbPath });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const report = generateMorningDigest(repo, { planId, sinceIso });

        let telegramMessageId: number | null = null;
        if (sendTelegram) {
          let api: TelegramBotApiClient;
          let allowedUserId: number;
          let allowedChatId: number;

          if (options.telegramApiOverride !== undefined) {
            api = options.telegramApiOverride;
            allowedUserId = options.telegramUserIdOverride ?? 1;
            allowedChatId = options.telegramChatIdOverride ?? 1;
          } else {
            const token = process.env.TELEGRAM_BOT_TOKEN;
            const userRaw = process.env.TELEGRAM_ALLOWED_USER_ID;
            const chatRaw = process.env.TELEGRAM_ALLOWED_CHAT_ID;
            if (!token || !userRaw || !chatRaw) {
              io.stderr(
                '[orch] --send-telegram requires TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID, and TELEGRAM_ALLOWED_CHAT_ID\n',
              );
              return 2;
            }
            allowedUserId = Number.parseInt(userRaw, 10);
            allowedChatId = Number.parseInt(chatRaw, 10);
            if (!Number.isInteger(allowedUserId) || !Number.isInteger(allowedChatId)) {
              io.stderr(
                '[orch] TELEGRAM_ALLOWED_USER_ID and TELEGRAM_ALLOWED_CHAT_ID must be numeric\n',
              );
              return 2;
            }
            api = new HttpTelegramBotApiClient({ botToken: token });
          }

          const bot = new TelegramHitlBot({
            repo,
            api,
            allowedUserId,
            allowedPrivateChatId: allowedChatId,
          });
          const sent = await bot.sendMorningDigest(report);
          telegramMessageId = sent.messageId;
        }

        if (asJson) {
          io.stdout(
            `${JSON.stringify(
              {
                ...report,
                telegram_sent: sendTelegram,
                telegram_message_id: telegramMessageId,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          io.stdout(`${formatMorningDigestCli(report)}\n`);
          if (sendTelegram && telegramMessageId !== null) {
            io.stdout(`[orch digest] Sent to Telegram (message_id=${telegramMessageId})\n`);
          }
        }
        return 0;
      } finally {
        handle.close();
      }
    }

    if (command === 'plan') {
      const subcommand = parsed.positionals[0];
      const filePath = parsed.positionals[1];
      if (subcommand === undefined || filePath === undefined) {
        io.stderr(
          '[orch] Usage: orch plan <validate|request-approval|submit> <plan.json|plan.yaml> [options]\n',
        );
        return 2;
      }

      if (subcommand === 'validate') {
        const rawPlan = await loadPlanInputFile(filePath);
        const result = lintPlanWithRepoStack(rawPlan);
        if (asJson) {
          io.stdout(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.valid) {
          io.stdout(`Plan "${result.plan!.plan_id}" is VALID (spec_hash=${result.spec_hash})\n`);
        } else {
          io.stderr(`Plan validation FAILED (${result.errors.length} error(s)):\n`);
          for (const err of result.errors) {
            io.stderr(`  - [${err.code}] ${err.path}: ${err.message}\n`);
          }
        }
        return result.valid ? 0 : 1;
      }

      if (subcommand === 'request-approval') {
        const rawPlan = await loadPlanInputFile(filePath);
        const { dbPath } = resolvePaths(parsed.flags);
        const channelRaw = getStringFlag(parsed.flags, '--channel');
        if (
          channelRaw !== undefined &&
          channelRaw !== 'telegram' &&
          channelRaw !== 'interactive_verified'
        ) {
          io.stderr('[orch] --channel must be telegram or interactive_verified\n');
          return 2;
        }
        const requiredChannel =
          channelRaw === 'telegram' || channelRaw === 'interactive_verified'
            ? channelRaw
            : 'telegram';
        const handle = openOrchestratorDb({ dbPath });
        try {
          const repo = new OrchestratorRepository(handle.db);
          const service = new PlanSubmissionService({ repo });
          const req = service.requestApproval(rawPlan, { requiredChannel });
          if (asJson) {
            io.stdout(`${JSON.stringify(req, null, 2)}\n`);
          } else {
            io.stdout(
              `Created ${req.challenge.required_channel} approval challenge "${req.challenge.challenge_id}" for "${req.plan_id}" (spec_hash=${req.spec_hash}, expires=${req.challenge.expires_at})\n`,
            );
          }
          return 0;
        } finally {
          handle.close();
        }
      }

      if (subcommand === 'submit') {
        const challengeId = getStringFlag(parsed.flags, '--challenge');
        if (challengeId === undefined) {
          io.stderr(
            '[orch] Usage: orch plan submit <plan.json|plan.yaml> --challenge <challenge_id> [--db <path>] [--json]\n',
          );
          return 2;
        }
        const rawPlan = await loadPlanInputFile(filePath);
        const { dbPath } = resolvePaths(parsed.flags);
        const handle = openOrchestratorDb({ dbPath });
        try {
          const repo = new OrchestratorRepository(handle.db);
          const service = new PlanSubmissionService({ repo });
          const submitted = service.submit(rawPlan, { challengeId });
          if (asJson) {
            io.stdout(
              `${JSON.stringify(
                {
                  plan_id: submitted.plan.plan_id,
                  status: submitted.plan.status,
                  spec_hash: submitted.plan.spec_hash,
                  already_imported: submitted.alreadyImported,
                  runs: submitted.runs.map((r) => ({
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
              `Submitted approved plan "${submitted.plan.plan_id}" (status=${submitted.plan.status}, runs=${submitted.runs.length})\n`,
            );
          }
          return 0;
        } finally {
          handle.close();
        }
      }

      io.stderr(
        `[orch] Unknown plan subcommand "${subcommand}". Expected validate, request-approval, or submit.\n`,
      );
      return 2;
    }

    if (command === 'spec') {
      const action = parsed.positionals[0];
      const specId = parsed.positionals[1];
      const repoPath = getStringFlag(parsed.flags, '--repo');
      if (action !== 'check' || !specId || !repoPath) {
        io.stderr(
          '[orch] Usage: orch spec check <id> --repo <dir> [--db <path>] [--home <dir>] [--json]\n',
        );
        return 2;
      }
      const { checkBlackboardSpec } = await import('@memorybox/orch-mcp');
      const { dbPath } = resolvePaths(parsed.flags);
      const handle = openOrchestratorDb({ dbPath });
      try {
        const result = await checkBlackboardSpec(
          new OrchestratorRepository(handle.db),
          repoPath,
          specId,
        );
        io.stdout(
          asJson
            ? `${JSON.stringify(result, null, 2)}\n`
            : `${result.valid ? 'Spec is in sync' : 'Spec needs attention'}: ${result.drift.join(' ')}\n`,
        );
        return result.valid ? 0 : 1;
      } finally {
        handle.close();
      }
    }

    if (command === 'run' || command === 'resume') {
      const { orchestratorHome, dbPath } = resolvePaths(parsed.flags);
      const planId = getStringFlag(parsed.flags, '--plan');
      const runId =
        command === 'resume'
          ? (parsed.positionals[0] ?? getStringFlag(parsed.flags, '--run'))
          : getStringFlag(parsed.flags, '--run');
      if (command === 'resume' && daemonStatus(orchestratorHome).state === 'running') {
        const handle = openOrchestratorDb({ dbPath });
        try {
          const repo = new OrchestratorRepository(handle.db);
          let runs;
          if (runId !== undefined) {
            const target = repo.getTaskRun(runId);
            if (target === null) {
              io.stderr(`[orch] TaskRun not found: "${runId}"\n`);
              return 1;
            }
            runs = [target];
          } else {
            runs = planId ? repo.listTaskRuns(planId) : repo.listTaskRuns();
          }
          const resumed: string[] = [];
          for (const run of runs) {
            if (run.state !== 'BLOCKED_ON_HUMAN') continue;
            repo.transitionTaskRun({
              runId: run.run_id,
              toState: 'RETRY_QUEUED',
              eventType: 'run.resume_requested',
              eventPayload: { requested_by: 'orch-cli', scoped_run_id: runId ?? null },
              updates: { blocked_reason: null, last_deny_cause: null },
            });
            resumed.push(run.run_id);
          }
          io.stdout(
            asJson
              ? `${JSON.stringify({ resumed }, null, 2)}\n`
              : `Requeued ${resumed.length} run(s); the daemon will continue them.\n`,
          );
          return 0;
        } finally {
          handle.close();
        }
      }
      const lock = acquireDaemonLock(orchestratorHome);
      let closeDb: (() => void) | undefined;
      try {
        const handle = openOrchestratorDb({ dbPath });
        closeDb = handle.close;
        const repo = new OrchestratorRepository(handle.db);
        if (command === 'resume' && runId !== undefined) {
          const target = repo.getTaskRun(runId);
          if (target === null) {
            io.stderr(`[orch] TaskRun not found: "${runId}"\n`);
            return 1;
          }
          if (target.state === 'BLOCKED_ON_HUMAN') {
            repo.transitionTaskRun({
              runId: target.run_id,
              toState: 'RETRY_QUEUED',
              eventType: 'run.resume_requested',
              eventPayload: { requested_by: 'orch-cli', scoped_run_id: runId },
              updates: { blocked_reason: null, last_deny_cause: null },
            });
          }
        }
        const policyPath = getStringFlag(parsed.flags, '--policy');
        const policy = policyPath
          ? await loadDaemonPolicy(orchestratorHome, policyPath)
          : undefined;
        const maker = options.makerOverride ?? policy?.maker ?? buildMakerFromFlags(parsed.flags);

        const { checker, allowDirectIntegration } = buildCheckerFromFlags(
          parsed.flags,
          options.checkerOverride,
        );
        const contextConfig = resolveMemoryBoxContextConfig(process.env);
        const gateSupervisor =
          options.gateSupervisorOverride ??
          new DaemonGateSupervisor(orchestratorHome, new AbortController().signal);
        const runner = new OrchestratorRunner({
          ...(contextConfig.token
            ? {
                contextClient: new ContextCompilerClient({
                  token: contextConfig.token,
                  socketPath: contextConfig.socketPath,
                }),
              }
            : {}),
          repo,
          orchestratorHome,
          maker,
          checker,
          gateSupervisor,
          allowDirectIntegration: policy === undefined && allowDirectIntegration,
          ...(policy === undefined
            ? {}
            : {
                makers: options.makerOverride ? undefined : policy.makers,
                checkerPool: options.checkerOverride ? undefined : policy.checkerPool,
                processingPolicy: policy.processingPolicy,
                concurrency: policy.concurrency,
                affinity: policy.affinity,
              }),
        });
        const summary = await runner.runAll({ planId, runId });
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
        try {
          closeDb?.();
        } finally {
          lock.release();
        }
      }
    }

    if (command === 'council') {
      if (process.env['MEMORYBOX_ROLE'] === 'executor') return 1;
      if (parsed.positionals[0] !== 'resolve') {
        io.stderr(
          '[orch] Usage: orch council resolve --session <id> --choice <text> --justification <text> [--db <path>]\n',
        );
        return 2;
      }
      const sessionId = getStringFlag(parsed.flags, '--session');
      const choice = getStringFlag(parsed.flags, '--choice');
      const justification = getStringFlag(parsed.flags, '--justification');
      if (sessionId === undefined || choice === undefined || justification === undefined) {
        io.stderr('[orch] Missing --session, --choice or --justification\n');
        return 2;
      }
      const { dbPath } = resolvePaths(parsed.flags);
      const { runCouncilResolveCli } = await import('./council-resolve.js');
      const outcome = await runCouncilResolveCli({
        dbPath,
        sessionId,
        choice,
        justification,
        isInteractive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        input: process.stdin,
        output: process.stdout,
      });
      if (outcome.status === 'refused') {
        io.stderr(`[orch] ${outcome.message}\n`);
        return outcome.exitCode;
      }
      io.stdout(`${JSON.stringify(outcome.resolution, null, 2)}\n`);
      return 0;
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
              runId: current.run_id,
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
            if (current.worktree_path !== null) {
              const plan = repo.getPlan(current.plan_id);
              if (plan !== null) {
                await removeDisposableWorktree(plan.repo_path, current.worktree_path).catch(
                  () => undefined,
                );
              }
            }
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
    io.stderr(`[orch] Error: ${redactString(err instanceof Error ? err.message : String(err))}\n`);
    return 1;
  }
}
