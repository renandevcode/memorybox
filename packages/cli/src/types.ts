export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

export type CliExitCode = typeof EXIT_OK | typeof EXIT_FAILURE | typeof EXIT_USAGE;

export interface CliIo {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Optional stdin reader override for deterministic hook testing. */
  readonly readStdin?: () => Promise<string>;
  /** Optional fetch override for deterministic CLI HTTP testing. */
  readonly fetchFn?: typeof fetch;
}
