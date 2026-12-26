import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { CliExitCode, CliIo } from '../types.js';
import { EXIT_OK, EXIT_USAGE } from '../types.js';
import { recordGuardrailEvaluation } from './stats.js';
import {
  buildSessionStartAdditionalContext,
  collectShellWarnings,
  collectStopWarnings,
  formatWarningsForHook,
  parseHookPayload,
} from './hook-runtime.js';

/**
 * Lightweight hook runtime. Imports ONLY the guardrails modules (no daemon, storage or
 * sqlite), so the hook process starts fast. Fail-open by contract: any error yields no
 * output and exit 0, so a client hook can never stall or block a tool call.
 */

/** Mirrors setup/paths.resolveBaseDir without importing the heavy setup barrel. */
export function resolveGuardBaseDir(io: Pick<CliIo, 'cwd' | 'env'>, baseDirFlag?: string): string {
  if (baseDirFlag !== undefined && baseDirFlag.trim().length > 0) {
    return path.resolve(io.cwd, baseDirFlag);
  }
  const envMemoryBoxHome = io.env['MEMORYBOX_HOME']?.trim();
  if (envMemoryBoxHome !== undefined && envMemoryBoxHome.length > 0) {
    return path.resolve(io.cwd, envMemoryBoxHome);
  }
  const envHome = io.env['HOME']?.trim();
  const home = envHome !== undefined && envHome.length > 0 ? path.resolve(envHome) : os.homedir();
  return path.join(home, '.memorybox');
}

async function readStdinBounded(io: CliIo, timeoutMs = 1000): Promise<string> {
  if (io.readStdin !== undefined) {
    return io.readStdin();
  }
  if (process.stdin.isTTY === true) {
    return '';
  }
  return new Promise<string>((resolve) => {
    let data = '';
    const timer = setTimeout(() => {
      process.stdin.pause();
      resolve(data);
    }, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      if (data.length < 1024 * 1024) {
        data += chunk;
      }
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

export async function runGuardHook(
  subcommand: string | undefined,
  argv: readonly string[],
  io: CliIo,
): Promise<CliExitCode> {
  if (io.env['MEMORYBOX_ROLE'] === 'executor') {
    return EXIT_OK; // SEC-001: executors never run local hooks.
  }
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { repo: { type: 'string', short: 'r' }, 'base-dir': { type: 'string' } },
      strict: false,
    });
    const payload = parseHookPayload(await readStdinBounded(io));
    const payloadCwd = typeof payload['cwd'] === 'string' ? payload['cwd'] : io.cwd;
    const repoFlag = typeof values.repo === 'string' ? values.repo : payloadCwd;
    const repoPath = path.resolve(io.cwd, repoFlag);
    const baseDir = resolveGuardBaseDir(
      io,
      typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined,
    );

    if (subcommand === 'session-start') {
      const additionalContext = buildSessionStartAdditionalContext(repoPath);
      io.stdout(
        `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } })}\n`,
      );
      return EXIT_OK;
    }

    if (subcommand === 'pre-tool-use') {
      const toolInput = payload['tool_input'];
      const command =
        payload['tool_name'] === 'Bash' &&
        typeof toolInput === 'object' &&
        toolInput !== null &&
        typeof (toolInput as Record<string, unknown>)['command'] === 'string'
          ? ((toolInput as Record<string, unknown>)['command'] as string)
          : null;
      if (command !== null) {
        const warnings = collectShellWarnings(command, repoPath);
        await recordGuardrailEvaluation({
          baseDir,
          surface: 'shell_command',
          warnings,
          env: io.env,
        });
        const text = formatWarningsForHook(warnings);
        if (text !== null) {
          io.stdout(
            `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } })}\n`,
          );
        }
      }
      return EXIT_OK;
    }

    if (subcommand === 'stop') {
      const warnings = collectStopWarnings(repoPath);
      await recordGuardrailEvaluation({ baseDir, surface: 'git_diff', warnings, env: io.env });
      const text = formatWarningsForHook(warnings);
      if (text !== null) {
        io.stdout(`${JSON.stringify({ systemMessage: text })}\n`);
      }
      return EXIT_OK;
    }

    return EXIT_USAGE;
  } catch (error) {
    process.stderr.write(
      `[mb guard hook] fail-open: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return EXIT_OK;
  }
}
