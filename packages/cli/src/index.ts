export { CLI_VERSION, createDefaultCliIo, runCli } from './cli.js';
export { runCompileCommand } from './commands/compile.js';
export { runHandoffCommand } from './commands/handoff.js';
export { runReindexCommand } from './commands/reindex.js';
export {
  callDaemonHandoff,
  callDaemonReindex,
  isDaemonSocketActive,
  resolveCliToken,
  type CliUdsError,
  type ResolveCliTokenOptions,
} from './uds-client.js';
export { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from './types.js';
