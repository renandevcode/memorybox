import { runCompileCommand } from './commands/compile.js';
import { runConnectCommand } from './commands/connect.js';
import { runDaemonCommand } from './commands/daemon.js';
import { runDoctorCommand } from './commands/doctor.js';
import { runExportAgentsCommand } from './commands/export-agents.js';
import { runGuardCommand } from './commands/guard.js';
import { runEvalCommand } from './commands/eval.js';
import { runHandoffCommand } from './commands/handoff.js';
import { runHookCommand } from './commands/hook.js';
import { runInitCommand } from './commands/init.js';
import { runLintCommand } from './commands/lint.js';
import { runMetricsCommand } from './commands/metrics.js';
import { runNoteCommand } from './commands/note.js';
import { runAckCommand, runNotificationsCommand, runNotifyCommand } from './commands/notify.js';
import { runReceiptsCommand } from './commands/receipts.js';
import { runReindexCommand } from './commands/reindex.js';
import { runApproveCommand, runRejectCommand, runReviewCommand } from './commands/review.js';
import { runSessionCommand } from './commands/session.js';
import { runSkillsCommand } from './commands/skills.js';
import { runSpecCommand } from './commands/spec.js';
import { runSummaryCommand } from './commands/summary.js';
import { runSyncCommand } from './commands/sync.js';
import { runTelemetryCommand } from './commands/telemetry.js';
import { runUninstallCommand } from './commands/uninstall.js';
import { EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from './types.js';

export const CLI_VERSION = '0.1.0';

const ROOT_HELP = `Memory Box CLI (mb) v${CLI_VERSION}

Usage: mb <command> [options]

Commands:
  init       One-time idempotent repo onboarding (.memorybox, AGENTS/CLAUDE, hooks, handoff)
  connect    Safely connect Claude Code, Codex, and/or Antigravity CLI (with --dry-run & backups)
  uninstall  Restore configs or surgically remove Memory Box (preserves personal vault)
  doctor     Verify Node, Daemon socket 0600, SQLite WAL/FTS5, tokens and agent configs
  daemon     Control the single local Daemon process (start | stop | status)
  hook       Lightweight fail-open agent lifecycle hook handler (session-start | stop)
  compile    Compile .memorybox/constitution/*.md into AGENTS.md and CLAUDE.md
  note       Capture a quick personal note or quarantined team proposal in <= 2s
  notify     Send a short sanitized team notification (<= 280 chars) to a teammate
  notifications  List pending team notifications addressed to you
  ack        Acknowledge a pending team notification by ULID
  handoff    Capture or inspect a deterministic passive HandoffPacket via Git
  review     List proposed and contested shared memory items awaiting human review
  approve    Approve a quarantined memory item (proposed -> active, handles replaces_id)
  reject     Reject a quarantined memory item (proposed | contested -> rejected)
  receipts   Inspect MemoryReceipt audit records persisted by context_bootstrap
  lint       Check active memory items for Git commit drift, expiration, or unsafe paths
  summary    Generate a deterministic evidence-based sprint summary (--since <date>)
  telemetry  Manage 100% local opt-in telemetry (status | enable | disable | reset)
  metrics    View local observability metrics (tokens, latency, sync conflicts, reuse)
  session    Inspect or manage session taint state (status | taint | untaint)
  spec       Check blackboard integrity and acceptance evidence (check <id>)
  eval       Replay frozen historical runs and compare checker quality/cost (replay | compare)
  sync       Synchronize corporate memory with Sync Hub and renew 7-day Ed25519 lease
  skills     Explain verified Skill Pack guidance or pin releases for the project
  reindex    Rebuild the local SQLite FTS5 index from canonical personal Markdown files
  guard      Declarative warn-only guardrails (init | uninstall | doctor --repo <path>)
  export-agents  Compile the project briefing into a delimited AGENTS.md block (--repo <path>)

Global Options:
  -h, --help       Show this help message
  -v, --version    Print CLI version

Run "mb <command> --help" for command-specific options.
`;

export function createDefaultCliIo(): CliIo {
  return {
    cwd: process.cwd(),
    env: process.env,
    stdout: (text: string) => {
      process.stdout.write(text);
    },
    stderr: (text: string) => {
      process.stderr.write(text);
    },
  };
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = createDefaultCliIo(),
): Promise<CliExitCode> {
  const [command, ...rest] = argv;

  if (command === undefined || command === '-h' || command === '--help' || command === 'help') {
    io.stdout(ROOT_HELP);
    return EXIT_OK;
  }

  if (command === '-v' || command === '--version') {
    io.stdout(`${CLI_VERSION}\n`);
    return EXIT_OK;
  }

  switch (command) {
    case 'init':
      return runInitCommand(rest, io);
    case 'connect':
      return runConnectCommand(rest, io);
    case 'uninstall':
      return runUninstallCommand(rest, io);
    case 'doctor':
      return runDoctorCommand(rest, io);
    case 'eval':
      return runEvalCommand(rest, io);
    case 'daemon':
      return runDaemonCommand(rest, io);
    case 'hook':
      return runHookCommand(rest, io);
    case 'compile':
      return runCompileCommand(rest, io);
    case 'note':
      return runNoteCommand(rest, io);
    case 'notify':
      return runNotifyCommand(rest, io);
    case 'notifications':
      return runNotificationsCommand(rest, io);
    case 'ack':
      return runAckCommand(rest, io);
    case 'handoff':
      return runHandoffCommand(rest, io);
    case 'review':
      return runReviewCommand(rest, io);
    case 'approve':
      return runApproveCommand(rest, io);
    case 'reject':
      return runRejectCommand(rest, io);
    case 'receipts':
      return runReceiptsCommand(rest, io);
    case 'lint':
      return runLintCommand(rest, io);
    case 'summary':
      return runSummaryCommand(rest, io);
    case 'telemetry':
      return runTelemetryCommand(rest, io);
    case 'metrics':
      return runMetricsCommand(rest, io);
    case 'session':
      return runSessionCommand(rest, io);
    case 'spec':
      return runSpecCommand(rest, io);
    case 'skills':
      return runSkillsCommand(rest, io);
    case 'sync':
      return runSyncCommand(rest, io);
    case 'reindex':
      return runReindexCommand(rest, io);
    case 'guard':
      return runGuardCommand(rest, io);
    case 'export-agents':
      return runExportAgentsCommand(rest, io);
    default:
      io.stderr(`Unknown command: "${command}"\n\n${ROOT_HELP}`);
      return EXIT_USAGE;
  }
}
