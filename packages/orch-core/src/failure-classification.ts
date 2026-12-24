/**
 * Refined execution failure classification (Fase 2.2-A):
 * - `ENVIRONMENT_ERROR`: ENOENT, incompatible CLI version/model, bwrap/sandbox failure, auth/flag
 *   misconfiguration, or broken masked symlink -> 0 retries, run `orch doctor` diagnostics, and
 *   pause immediately in `BLOCKED_ON_HUMAN` with cause + suggested fix.
 * - `TRANSIENT_ERROR`: transient network/HTTP 5xx/429/CLI/timeout failure -> exponential backoff
 *   (`10s`, `1m`, `5m`, max 3 attempts) before eligible failover (preserving Checker exogeneity).
 * - `QUOTA_EXHAUSTED`: quota window exhausted -> cooldown & `WAITING_CAPACITY` / `WAITING_QUOTA`.
 */

export const TRANSIENT_BACKOFF_SCHEDULE_MS = Object.freeze([10_000, 60_000, 300_000] as const);
export const MAX_TRANSIENT_RETRY_ATTEMPTS = TRANSIENT_BACKOFF_SCHEDULE_MS.length;

export type ExecutionFailureClass = 'ENVIRONMENT_ERROR' | 'TRANSIENT_ERROR' | 'QUOTA_EXHAUSTED';

export interface ClassifiedExecutionFailure {
  readonly failureClass: ExecutionFailureClass;
  readonly reasonCode:
    | 'ENOENT_BINARY'
    | 'BWRAP_SANDBOX_FAILURE'
    | 'MODEL_OR_VERSION_INCOMPATIBLE'
    | 'AUTH_ERROR'
    | 'INVALID_FLAG'
    | 'QUOTA_EXHAUSTED'
    | 'TRANSIENT_NETWORK_OR_CLI';
  readonly maxRetries: number;
  readonly runDoctor: boolean;
  readonly suggestedFix: string;
}

export function getTransientBackoffDelayMs(
  retryIndexZeroBased: number,
  schedule: readonly number[] = TRANSIENT_BACKOFF_SCHEDULE_MS,
): number {
  if (schedule.length === 0) return 0;
  const clamped = Math.max(0, Math.min(retryIndexZeroBased, schedule.length - 1));
  return schedule[clamped]!;
}

export function classifyExecutionFailure(input: {
  readonly outcome: string;
  readonly summary: string;
  readonly exitCode?: number | null;
}): ClassifiedExecutionFailure {
  const outcome = input.outcome;
  const summary = input.summary;

  if (outcome === 'QUOTA_EXHAUSTED') {
    return {
      failureClass: 'QUOTA_EXHAUSTED',
      reasonCode: 'QUOTA_EXHAUSTED',
      maxRetries: 0,
      runDoctor: false,
      suggestedFix: 'Aguarde a janela de cota resetar ou habilite outro provedor na política.',
    };
  }

  if (outcome === 'AUTH_ERROR') {
    return {
      failureClass: 'ENVIRONMENT_ERROR',
      reasonCode: 'AUTH_ERROR',
      maxRetries: 0,
      runDoctor: true,
      suggestedFix: 'Refaça o login do CLI no host e valide com `orch doctor`.',
    };
  }

  if (outcome === 'INVALID_FLAG') {
    return {
      failureClass: 'ENVIRONMENT_ERROR',
      reasonCode: 'INVALID_FLAG',
      maxRetries: 0,
      runDoctor: true,
      suggestedFix: 'Atualize a versão do CLI ou ajuste as flags/modelo e rode `orch doctor`.',
    };
  }

  if (
    outcome === 'SANDBOX_VIOLATION' ||
    /\bbwrap:|Creating new namespace failed|SandboxUnavailableError|OS sandbox \(bwrap\) is unavailable|Read-only file system/i.test(
      summary,
    )
  ) {
    return {
      failureClass: 'ENVIRONMENT_ERROR',
      reasonCode: 'BWRAP_SANDBOX_FAILURE',
      maxRetries: 0,
      runDoctor: true,
      suggestedFix:
        'Verifique permissões de user namespace/AppArmor do bubblewrap e rode `orch doctor`.',
    };
  }

  if (
    /\bENOENT\b|command not found|not found in PATH|spawn\s+\S+\s+ENOENT|No such file or directory/i.test(
      summary,
    )
  ) {
    return {
      failureClass: 'ENVIRONMENT_ERROR',
      reasonCode: 'ENOENT_BINARY',
      maxRetries: 0,
      runDoctor: true,
      suggestedFix:
        'Instale o binário ausente no PATH do daemon (ou remova symlink apontando para pasta mascarada) e valide com `orch doctor`.',
    };
  }

  if (
    /unknown model|model[_\s-]?not[_\s-]?found|unsupported model|invalid model|deprecated model|incompatible version|version mismatch|not supported by this account|does not exist or you do not have access/i.test(
      summary,
    )
  ) {
    return {
      failureClass: 'ENVIRONMENT_ERROR',
      reasonCode: 'MODEL_OR_VERSION_INCOMPATIBLE',
      maxRetries: 0,
      runDoctor: true,
      suggestedFix:
        'Atualize o modelo configurado em `~/.orchestrator/policy.json` ou a versão do CLI e confirme com `orch doctor`.',
    };
  }

  return {
    failureClass: 'TRANSIENT_ERROR',
    reasonCode: 'TRANSIENT_NETWORK_OR_CLI',
    maxRetries: MAX_TRANSIENT_RETRY_ATTEMPTS,
    runDoctor: false,
    suggestedFix:
      'Verifique conectividade/estabilidade do provedor ou rode `orch doctor` antes de retomar.',
  };
}
