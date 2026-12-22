import { spawnSync } from 'node:child_process';
import { EXIT_FAILURE, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';

export function runSpecCommand(args: readonly string[], io: CliIo): CliExitCode {
  const [action, specId, ...rest] = args;
  if (action !== 'check' || !specId || rest.some((arg) => arg.startsWith('--'))) {
    io.stderr('Usage: mb spec check <id>\n');
    return EXIT_USAGE;
  }
  const result = spawnSync('orch', ['spec', 'check', specId, '--repo', io.cwd], {
    cwd: io.cwd,
    env: { ...process.env, ...io.env },
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.stdout) io.stdout(result.stdout);
  if (result.stderr) io.stderr(result.stderr);
  if (result.error) {
    io.stderr(`Could not run the Orchestrator spec checker: ${result.error.message}\n`);
    return EXIT_FAILURE;
  }
  return result.status === 0 ? 0 : result.status === 2 ? EXIT_USAGE : EXIT_FAILURE;
}
