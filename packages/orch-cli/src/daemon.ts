import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  ContextCompilerClient,
  GhCliPullRequestProvider,
  MemoryBoxReviewClient,
  acquireDaemonLock,
  daemonStatus,
  buildExecutorSandboxCommand,
  resolveSandboxEmptyDir,
  ProcessSupervisor,
  type SupervisedProcessSpec,
  generateMorningDigest,
  isSameProcess,
  OrchestratorRunner,
  OutboxDrainer,
  SystemdInhibitor,
  recoverOrchestratorState,
  redactString,
  removeDisposableWorktree,
  resolveMemoryBoxContextConfig,
  resolveMemoryBoxReviewConfig,
} from '@memorybox/orch-runtime';
import { HttpTelegramBotApiClient, TelegramHitlBot } from '@memorybox/orch-telegram';
import { loadDaemonPolicy } from './daemon-policy.js';
import type { OrchCliIO, RunOrchCliOptions } from './cli.js';

interface DaemonOptions {
  readonly orchestratorHome: string;
  readonly dbPath: string;
  readonly policyPath?: string;
  readonly watchdog?: boolean;
  readonly unitName?: string;
  readonly asJson: boolean;
  readonly io: OrchCliIO;
  readonly overrides: RunOrchCliOptions;
}

function escapeSystemdArg(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%')
    .replaceAll('$', '$$');
}

export function buildSystemdDaemonUnit(entrypoint: string): string {
  const executable = escapeSystemdArg(fs.realpathSync(entrypoint));
  return `[Unit]
Description=Memory Box Orchestrator
After=network-online.target
Wants=network-online.target
OnFailure=orch-daemon-failure@%n.service

[Service]
Type=simple
Environment="PATH=%h/.nvm/versions/node/v22.23.5/bin:%h/.nvm/versions/node/v20.20.2/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin"
EnvironmentFile=%h/.orchestrator/.env
ExecStart="%h/.nvm/versions/node/v22.23.5/bin/node" "${executable}" daemon run-foreground
Restart=on-failure
RestartSec=3s
UMask=0077

[Install]
WantedBy=default.target
`;
}

export function buildSystemdWatchdogUnit(entrypoint: string): string {
  const executable = escapeSystemdArg(fs.realpathSync(entrypoint));
  return `[Unit]
Description=Memory Box Orchestrator Watchdog Alert (%i)
After=network-online.target

[Service]
Type=oneshot
Environment="PATH=%h/.nvm/versions/node/v22.23.5/bin:%h/.nvm/versions/node/v20.20.2/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin"
EnvironmentFile=%h/.orchestrator/.env
ExecStart="%h/.nvm/versions/node/v22.23.5/bin/node" "${executable}" daemon notify-failure --unit %i
UMask=0077
`;
}

export function formatDaemonFailureAlertText(unitName: string): string {
  const safeUnit = redactString(unitName.trim() || 'orch-daemon.service').slice(0, 80);
  return [
    '🚨 O serviço do Orquestrador parou inesperadamente',
    '',
    `Serviço: ${safeUnit}`,
    'O processo não está mais ativo. Rode "orch doctor" ou verifique o serviço para retomar suas tarefas com segurança.',
  ].join('\n');
}

function loadEnvironment(home: string): void {
  try {
    process.loadEnvFile(path.join(home, '.env'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function periodic(
  signal: AbortSignal,
  intervalMs: number,
  work: () => Promise<unknown>,
): Promise<void> {
  while (!signal.aborted) {
    await work();
    await delay(intervalMs, undefined, { signal }).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
  }
}

class DaemonShutdown extends Error {}

class DaemonSupervisor extends ProcessSupervisor {
  constructor(private readonly shutdown: AbortSignal) {
    super();
  }

  override async run(spec: SupervisedProcessSpec) {
    const signal = spec.signal ? AbortSignal.any([spec.signal, this.shutdown]) : this.shutdown;
    if (this.shutdown.aborted) throw new DaemonShutdown('Daemon is stopping');
    const result = await super.run({ ...spec, signal });
    if (this.shutdown.aborted) throw new DaemonShutdown('Daemon is stopping');
    return result;
  }
}

export class DaemonGateSupervisor extends DaemonSupervisor {
  constructor(
    private readonly orchestratorHome: string,
    signal: AbortSignal,
  ) {
    super(signal);
  }

  override run(spec: SupervisedProcessSpec) {
    const sandbox = buildExecutorSandboxCommand({
      worktreeDir: spec.cwd,
      command: [spec.executable, ...spec.argv],
      emptyRoDir: resolveSandboxEmptyDir(this.orchestratorHome),
      maskDirs: [this.orchestratorHome],
      networkDisabled: true,
      allowlistedEnv: {
        CI: '1',
        COREPACK_ENABLE_NETWORK: '0',
        npm_config_offline: 'true',
        PYTHONDONTWRITEBYTECODE: '1',
        GOCACHE: '/tmp/go-build-cache',
      },
    });
    return super.run({ ...spec, ...sandbox });
  }
}

async function runForeground(options: DaemonOptions): Promise<void> {
  const { orchestratorHome, dbPath, overrides } = options;
  const lock = acquireDaemonLock(orchestratorHome, false);
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let closeDb: (() => void) | undefined;
  const log = (message: string) => options.io.stderr(`[orch daemon] ${redactString(message)}\n`);
  try {
    const home = fs.realpathSync(orchestratorHome);
    const db = fs.existsSync(dbPath)
      ? fs.realpathSync(dbPath)
      : path.join(fs.realpathSync(path.dirname(dbPath)), path.basename(dbPath));
    if (!db.startsWith(home + path.sep))
      throw new Error('The daemon state DB must be inside its isolated --home directory');
    loadEnvironment(orchestratorHome);
    const token = process.env['TELEGRAM_BOT_TOKEN'];
    const eventToken = process.env['ORCH_EVENTS_TOKEN'];
    const contextConfig = resolveMemoryBoxContextConfig(process.env);
    const contextToken = contextConfig.token;
    const socketPath = contextConfig.socketPath;
    const reviewConfig = resolveMemoryBoxReviewConfig(process.env);
    const memoryReviewClient = reviewConfig.token
      ? new MemoryBoxReviewClient({
          token: reviewConfig.token,
          socketPath: reviewConfig.socketPath,
        })
      : undefined;
    const userId =
      overrides.telegramUserIdOverride ?? Number(process.env['TELEGRAM_ALLOWED_USER_ID']);
    const chatId =
      overrides.telegramChatIdOverride ?? Number(process.env['TELEGRAM_ALLOWED_CHAT_ID']);
    if (
      (!token && !overrides.telegramApiOverride) ||
      !Number.isSafeInteger(userId) ||
      userId <= 0 ||
      !Number.isSafeInteger(chatId) ||
      chatId <= 0
    ) {
      throw new Error(
        'Configure TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID and TELEGRAM_ALLOWED_CHAT_ID',
      );
    }
    if (!eventToken)
      throw new Error('Configure ORCH_EVENTS_TOKEN with the events:append capability');
    const config = await loadDaemonPolicy(orchestratorHome, options.policyPath);
    const handle = openOrchestratorDb({ dbPath });
    closeDb = handle.close;
    const repo = new OrchestratorRepository(handle.db);
    const api =
      overrides.telegramApiOverride ??
      new HttpTelegramBotApiClient({ botToken: token!, requestTimeoutMs: 6_000 });
    const bot = new TelegramHitlBot({
      repo,
      api,
      allowedUserId: userId,
      allowedPrivateChatId: chatId,
      pollTimeoutSeconds: 2,
      memoryReviewClient,
      onRunsCancelled: async (runs) => {
        for (const run of runs) {
          if (run.worktree_path === null) continue;
          const plan = repo.getPlan(run.plan_id);
          if (plan !== null) {
            await removeDisposableWorktree(plan.repo_path, run.worktree_path).catch(
              () => undefined,
            );
          }
        }
      },
    });
    const outbox = new OutboxDrainer({
      repo,
      socketPath,
      token: eventToken,
      batchSize: 8,
      connectTimeoutMs: 1_000,
    });
    const runner = new OrchestratorRunner({
      repo,
      orchestratorHome,
      processingPolicy: config.processingPolicy,
      supervisor: new DaemonSupervisor(shutdown.signal),
      gateSupervisor: new DaemonGateSupervisor(orchestratorHome, shutdown.signal),
      maker: overrides.makerOverride ?? config.maker,
      makers: overrides.makerOverride ? undefined : config.makers,
      concurrency: config.concurrency,
      affinity: config.affinity,
      checkerPool: overrides.checkerOverride
        ? { version: 1, checkers: [overrides.checkerOverride] }
        : config.checkerPool,
      contextClient: contextToken
        ? new ContextCompilerClient({ token: contextToken, socketPath })
        : undefined,
      publication: {
        enabled: process.env['ORCH_DISABLE_PR_PUBLISH'] !== '1',
        prProvider: new GhCliPullRequestProvider(),
      },
      onOperationalAlert: async (message) => {
        log(message);
        try {
          await api.sendMessage({ chat_id: chatId, text: redactString(message) });
        } catch (error) {
          log(`Telegram alert delivery failed: ${String(error)}`);
        }
      },
      hooks: {
        onRunStateChanged: async (run) => {
          try {
            await bot.notifyRunStatus(run.run_id);
          } catch (error) {
            log(`Telegram run status notification failed: ${String(error)}`);
          }
        },
      },
    });
    const bootEventSeq = repo.getLatestEventSeq();
    const recovered = await recoverOrchestratorState({ repo, orchestratorHome });
    log(`Recovered ${recovered.recoveredRuns.length} runs`);
    for (const rec of recovered.recoveredRuns) {
      if (
        rec.finalState === 'APPROVED' ||
        rec.finalState === 'BLOCKED_ON_HUMAN' ||
        rec.finalState === 'FAILED_TERMINAL'
      ) {
        try {
          await bot.notifyRunStatus(rec.runId);
        } catch (error) {
          log(`Telegram recovery status notification failed: ${String(error)}`);
        }
      }
    }
    lock.markReady();
    if (shutdown.signal.aborted) return;

    bot.startPolling({
      onError: (error) => log(String(error)),
      sinceRunNotificationEventSeq: bootEventSeq,
    });
    const digestIntervalMs = 24 * 60 * 60 * 1000;
    let lastDigest = Date.parse(repo.getDaemonDigestSentAt() ?? '');
    if (!Number.isFinite(lastDigest)) {
      lastDigest = Date.now();
      repo.setDaemonDigestSentAt(new Date(lastDigest).toISOString());
    }
    const inhibitor = new SystemdInhibitor({
      onFallback: (reason) => log(`Sleep inhibitor fallback: ${reason}`),
    });
    const loops = [
      periodic(shutdown.signal, 250, async () => {
        if (runner.hasActiveWork()) {
          inhibitor.acquire();
        }
        try {
          const dispatched = await runner.dispatchQueue({ signal: shutdown.signal });
          if (dispatched.length > 0 || runner.hasActiveWork()) {
            inhibitor.acquire();
          } else {
            inhibitor.release();
          }
        } finally {
          if (!runner.hasActiveWork()) {
            inhibitor.release();
          }
        }
      }),
      periodic(shutdown.signal, 1_000, () => outbox.drainOnce()),
      periodic(shutdown.signal, 60_000, async () => {
        if (Date.now() - lastDigest < digestIntervalMs) return;
        try {
          await bot.sendMorningDigest(
            generateMorningDigest(repo, { sinceIso: new Date(lastDigest).toISOString() }),
          );
          lastDigest = Date.now();
          repo.setDaemonDigestSentAt(new Date(lastDigest).toISOString());
        } catch (error) {
          log(`Telegram digest delivery failed: ${String(error)}`);
        }
      }),
      ...(memoryReviewClient !== undefined
        ? [
            periodic(shutdown.signal, 60_000, async () => {
              try {
                await bot.sendPendingMemoryReviewCards();
              } catch (error) {
                log(`Memory Box review queue poll failed: ${String(error)}`);
              }
            }),
          ]
        : []),
    ];
    try {
      await Promise.all(loops);
    } catch (error) {
      if (!(error instanceof DaemonShutdown && shutdown.signal.aborted)) throw error;
    } finally {
      stop();
      inhibitor.release();
      await Promise.allSettled([...loops, bot.stopPolling()]);
    }
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    try {
      closeDb?.();
    } finally {
      lock.release();
    }
  }
}

export async function runDaemonCommand(
  command: string | undefined,
  options: DaemonOptions,
): Promise<number> {
  const entrypoint = process.argv[1];
  if (command === 'systemd-unit') {
    if (!entrypoint) throw new Error('Missing orch CLI entrypoint');
    const daemonUnit = buildSystemdDaemonUnit(entrypoint);
    const watchdogUnit = buildSystemdWatchdogUnit(entrypoint);
    if (options.asJson) {
      options.io.stdout(
        `${JSON.stringify(
          {
            daemon_unit_name: 'orch-daemon.service',
            watchdog_unit_name: 'orch-daemon-failure@.service',
            daemon_unit: daemonUnit,
            watchdog_unit: watchdogUnit,
          },
          null,
          2,
        )}\n`,
      );
    } else if (options.watchdog) {
      options.io.stdout(watchdogUnit);
    } else {
      options.io.stdout(daemonUnit);
    }
    return 0;
  }
  if (command === 'watchdog-unit') {
    if (!entrypoint) throw new Error('Missing orch CLI entrypoint');
    options.io.stdout(buildSystemdWatchdogUnit(entrypoint));
    return 0;
  }
  if (command === 'notify-failure') {
    loadEnvironment(options.orchestratorHome);
    const token = process.env['TELEGRAM_BOT_TOKEN'];
    const chatId =
      options.overrides.telegramChatIdOverride ?? Number(process.env['TELEGRAM_ALLOWED_CHAT_ID']);
    if (
      (!token && !options.overrides.telegramApiOverride) ||
      !Number.isSafeInteger(chatId) ||
      chatId <= 0
    ) {
      options.io.stderr(
        '[orch daemon notify-failure] Configure TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_CHAT_ID\n',
      );
      return 1;
    }
    const api =
      options.overrides.telegramApiOverride ??
      new HttpTelegramBotApiClient({ botToken: token!, requestTimeoutMs: 6_000 });
    const unitName = options.unitName ?? 'orch-daemon.service';
    const text = formatDaemonFailureAlertText(unitName);
    const sent = await api.sendMessage({ chat_id: chatId, text });
    options.io.stdout(
      options.asJson
        ? `${JSON.stringify({ sent: true, unit: unitName, message_id: sent.message_id })}\n`
        : `[orch watchdog] Sent failure alert for ${unitName} (message_id=${sent.message_id})\n`,
    );
    return 0;
  }
  if (command === 'run-foreground') {
    await runForeground(options);
    return 0;
  }
  if (command === 'status') {
    const status = daemonStatus(options.orchestratorHome);
    options.io.stdout(
      options.asJson
        ? `${JSON.stringify(status)}\n`
        : `orch daemon ${status.state}${status.state === 'running' ? ` (PID ${status.pid})` : ''}\n`,
    );
    return status.state === 'stopped' ? 1 : 0;
  }
  if (command === 'stop') {
    const status = daemonStatus(options.orchestratorHome);
    if (status.state === 'starting')
      throw new Error('Daemon is acquiring the lock. Retry stop once the PID is published');
    if (status.state === 'stopped') return 0;
    if (isSameProcess(status.pid, status.startTime)) process.kill(status.pid, 'SIGTERM');
    for (let tick = 0; tick < 100; tick += 1) {
      if (!isSameProcess(status.pid, status.startTime)) return 0;
      await delay(100);
    }
    throw new Error(`Daemon PID ${status.pid} is still shutting down`);
  }
  if (command === 'start') {
    if (!entrypoint) throw new Error('Missing orch CLI entrypoint');
    if (daemonStatus(options.orchestratorHome).state !== 'stopped') return 0;
    const logPath = path.join(options.orchestratorHome, 'daemon.log');
    const logFd = fs.openSync(
      logPath,
      fs.constants.O_WRONLY |
        fs.constants.O_APPEND |
        fs.constants.O_CREAT |
        fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const args = [
        entrypoint,
        'daemon',
        'run-foreground',
        '--home',
        options.orchestratorHome,
        '--db',
        options.dbPath,
      ];
      if (options.policyPath) args.push('--policy', options.policyPath);
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      for (let tick = 0; tick < 100; tick += 1) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        const status = daemonStatus(options.orchestratorHome);
        if (status.state === 'running') {
          options.io.stdout(`orch daemon running (PID ${status.pid})\n`);
          return 0;
        }
        await delay(100);
      }
      throw new Error(`Daemon did not start. See ${logPath}`);
    } finally {
      fs.closeSync(logFd);
    }
  }
  options.io.stderr(
    'Usage: orch daemon start|stop|status|run-foreground|systemd-unit|watchdog-unit|notify-failure [--home <dir>] [--db <path>] [--policy <path>]\n',
  );
  return 2;
}
