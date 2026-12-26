import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ContentHash,
  GateStatus,
  OutboxEventEnvelope,
  PlanSpec,
  PlanTask,
} from '@memorybox/contracts';
import {
  DEFAULT_GATE_CATALOG,
  computeFailureFingerprint,
  detectZeroTestsExecuted,
  evaluateScopeGuard,
  generateUlid,
  normalizeRepoRelativePath,
  type GateCatalog,
  type ScopeGuardResult,
  type WorktreeFileChange,
} from '@memorybox/orch-core';
import type { OrchestratorRepository } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import { collectWorktreeChanges, findModifiedGateConfigs } from './git-worktree.js';
import { resolveGateCatalogAtCommit } from './repo-stack.js';
import type { ProcessSupervisor } from './supervisor.js';
import { ensureWorkspaceDependenciesBuilt } from './worktree-deps.js';

export interface GateCheckOutcome {
  readonly gateId: string;
  readonly required: boolean;
  readonly status: GateStatus;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly failureFingerprint: ContentHash | null;
  readonly outputRedacted: string;
}

export interface DeterministicGateSuiteResult {
  readonly passed: boolean;
  readonly scopeGuard: ScopeGuardResult;
  readonly changes: readonly WorktreeFileChange[];
  readonly diffHash: ContentHash;
  readonly diffRedacted: string;
  readonly checks: readonly GateCheckOutcome[];
  readonly primaryFailureFingerprint: ContentHash | null;
  readonly redactedFeedback: string;
}

export interface RunDeterministicGatesInput {
  readonly repo: OrchestratorRepository;
  readonly supervisor: ProcessSupervisor;
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly runId: string;
  readonly attemptId: string;
  readonly makerExecutionId: string;
  readonly fencingToken: number;
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly artifactDir: string;
  readonly catalog?: GateCatalog;
  readonly sourceId?: string;
  readonly allowEmptyDiff?: boolean;
  readonly onGateProcessSpawned?: (executionId: string) => void | Promise<void>;
}

function buildGateOutboxEnvelope(input: {
  readonly repo: OrchestratorRepository;
  readonly sourceId: string;
  readonly runId: string;
  readonly fencingToken: number;
  readonly gateId: string;
  readonly executionId: string;
  readonly status: GateStatus;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly baseSha: string;
  readonly failureFingerprint: ContentHash | null;
  readonly summary: string;
}): OutboxEventEnvelope {
  const stream = `run:${input.runId}`;
  const seq = input.repo.peekNextStreamSeq(stream);
  return {
    schema_version: 1,
    event_id: generateUlid(),
    source_id: input.sourceId,
    stream,
    seq,
    epoch: null,
    occurred_at: new Date().toISOString(),
    fencing_token: input.fencingToken,
    provenance: {
      origin: 'gate',
      integrity: 'verified',
      taint: 'clean',
      review: 'unreviewed',
      channel: 'control_plane_gate',
    },
    event_type: 'gate.finished',
    payload: {
      gate_id: input.gateId,
      execution_id: input.executionId,
      status: input.status,
      exit_code: input.exitCode,
      duration_ms: input.durationMs,
      failure_fingerprints: input.failureFingerprint !== null ? [input.failureFingerprint] : [],
      config_sha: input.baseSha,
      summary: input.summary,
    },
  };
}

async function runBuiltinGate(
  builtin: 'file_exists' | 'grep',
  worktreePath: string,
  args: Readonly<Record<string, string | number | boolean>>,
): Promise<{ readonly passed: boolean; readonly exitCode: number; readonly output: string }> {
  const rawPath = String(args['path'] ?? '');
  const relPath = normalizeRepoRelativePath(rawPath);
  if (relPath === null) {
    return { passed: false, exitCode: 2, output: `Invalid path argument: "${rawPath}"` };
  }
  const absPath = path.join(worktreePath, relPath);

  if (builtin === 'file_exists') {
    try {
      await fs.access(absPath);
      return { passed: true, exitCode: 0, output: `file_exists OK: ${relPath}` };
    } catch {
      return {
        passed: false,
        exitCode: 1,
        output: `file_exists FAILED: ${relPath} does not exist`,
      };
    }
  }

  // grep builtin
  const patternStr = String(args['pattern'] ?? '');
  const negate = args['negate'] === true;
  let content: string;
  try {
    content = await fs.readFile(absPath, 'utf8');
  } catch {
    return { passed: false, exitCode: 1, output: `grep FAILED: cannot read ${relPath}` };
  }
  const regex = new RegExp(patternStr);
  const matched = regex.test(content);
  const passed = negate ? !matched : matched;
  return {
    passed,
    exitCode: passed ? 0 : 1,
    output: passed
      ? `grep OK (${negate ? 'negated ' : ''}match) on ${relPath}`
      : `grep FAILED: pattern /${patternStr}/ ${negate ? 'unexpectedly matched' : 'did not match'} ${relPath}`,
  };
}

/**
 * Zero-LLM deterministic Gate Runner (SEC-005, SEC-008):
 * 1. Runs `scope_guard` + verifies gate config files against `base_sha`.
 * 2. Executes every `AcceptanceCheck` strictly via the named `GateCatalog` (never free shell).
 * 3. Redacts all outputs via `@memorybox/redaction` before persisting to SQLite or disk.
 */
export async function runDeterministicGates(
  input: RunDeterministicGatesInput,
): Promise<DeterministicGateSuiteResult> {
  const sourceId = input.sourceId ?? 'orchestrator';
  let resolvedRepoGates: ReturnType<typeof resolveGateCatalogAtCommit> | null = null;
  let gateConfigLoadError: string | null = null;
  if (input.catalog === undefined) {
    try {
      // SEC-005 / Fase 2.2-A: ALWAYS read Gate stack & optional `.orch/gate.yml` strictly from
      // the immutable `baseSha` commit — NEVER from files edited by the Maker in `worktreePath`.
      resolvedRepoGates = resolveGateCatalogAtCommit(input.worktreePath, input.baseSha, {
        mode: 'runtime',
      });
    } catch (err) {
      gateConfigLoadError = redactText(
        `Invalid base-commit Gate configuration at ${input.baseSha}: ${err instanceof Error ? err.message : String(err)}`,
      ).redacted;
    }
  }
  const catalog = input.catalog ?? resolvedRepoGates?.catalog ?? DEFAULT_GATE_CATALOG;
  const detectedStackKind = resolvedRepoGates?.stack.kind ?? 'custom';

  const collected = await collectWorktreeChanges(input.worktreePath, input.baseSha);

  // Double-check gate config integrity against base_sha (SEC-005).
  const modifiedGateConfigs = await findModifiedGateConfigs(input.worktreePath, input.baseSha);
  const scopeGuard = evaluateScopeGuard({
    task: input.task,
    planAuthorizedEffects: input.plan.authorized_effects,
    changes: collected.changes,
    agentInstructionsApproved: input.repo.hasApprovedAgentInstructionDiff(
      input.runId,
      collected.diffHash,
    ),
    allowEmptyDiff: input.allowEmptyDiff,
  });

  // Record scope_guard as a deterministic gate run.
  const scopeOutputRaw = scopeGuard.compliant
    ? `scope_guard OK (${collected.changes.length} file(s) changed, config_sha=${input.baseSha})`
    : [
        ...scopeGuard.violations.map((v) => `[${v.code}] ${v.path}: ${v.message}`),
        ...(modifiedGateConfigs.length > 0
          ? [
              `Modified gate configs vs base_sha ${input.baseSha}: ${modifiedGateConfigs.join(', ')}`,
            ]
          : []),
      ].join('\n');
  const scopeOutputRedacted = redactText(scopeOutputRaw).redacted;
  const scopeFingerprint = scopeGuard.compliant
    ? null
    : computeFailureFingerprint('scope_guard', 1, scopeOutputRedacted);

  input.repo.recordGateRun({
    runId: input.runId,
    attemptId: input.attemptId,
    executionId: input.makerExecutionId,
    gateId: 'scope_guard',
    status: scopeGuard.compliant ? 'passed' : 'failed',
    exitCode: scopeGuard.compliant ? 0 : 1,
    durationMs: 0,
    configSha: input.baseSha,
    failureFingerprint: scopeFingerprint,
    outputRedacted: scopeOutputRedacted,
    outboxEnvelope: buildGateOutboxEnvelope({
      repo: input.repo,
      sourceId,
      runId: input.runId,
      fencingToken: input.fencingToken,
      gateId: 'scope_guard',
      executionId: input.makerExecutionId,
      status: scopeGuard.compliant ? 'passed' : 'failed',
      exitCode: scopeGuard.compliant ? 0 : 1,
      durationMs: 0,
      baseSha: input.baseSha,
      failureFingerprint: scopeFingerprint,
      summary: scopeOutputRedacted.slice(0, 500),
    }),
  });

  if (!scopeGuard.compliant) {
    return {
      passed: false,
      scopeGuard,
      changes: collected.changes,
      diffHash: collected.diffHash,
      diffRedacted: collected.diffRedacted,
      checks: [
        {
          gateId: 'scope_guard',
          required: true,
          status: 'failed',
          exitCode: 1,
          durationMs: 0,
          failureFingerprint: scopeFingerprint,
          outputRedacted: scopeOutputRedacted,
        },
      ],
      primaryFailureFingerprint: scopeFingerprint,
      redactedFeedback: scopeOutputRedacted,
    };
  }

  if (gateConfigLoadError !== null) {
    const fp = computeFailureFingerprint('gate_config_base', 2, gateConfigLoadError);
    input.repo.recordGateRun({
      runId: input.runId,
      attemptId: input.attemptId,
      executionId: input.makerExecutionId,
      gateId: 'gate_config_base',
      status: 'errored',
      exitCode: 2,
      durationMs: 0,
      configSha: input.baseSha,
      failureFingerprint: fp,
      outputRedacted: gateConfigLoadError,
      outboxEnvelope: buildGateOutboxEnvelope({
        repo: input.repo,
        sourceId,
        runId: input.runId,
        fencingToken: input.fencingToken,
        gateId: 'gate_config_base',
        executionId: input.makerExecutionId,
        status: 'errored',
        exitCode: 2,
        durationMs: 0,
        baseSha: input.baseSha,
        failureFingerprint: fp,
        summary: gateConfigLoadError.slice(0, 500),
      }),
    });
    return {
      passed: false,
      scopeGuard,
      changes: collected.changes,
      diffHash: collected.diffHash,
      diffRedacted: collected.diffRedacted,
      checks: [
        {
          gateId: 'gate_config_base',
          required: true,
          status: 'errored',
          exitCode: 2,
          durationMs: 0,
          failureFingerprint: fp,
          outputRedacted: gateConfigLoadError,
        },
      ],
      primaryFailureFingerprint: fp,
      redactedFeedback: gateConfigLoadError,
    };
  }

  const checks: GateCheckOutcome[] = [];
  let allRequiredPassed = true;
  let executedRequiredChecks = 0;
  let primaryFailureFingerprint: ContentHash | null = null;
  const feedbackParts: string[] = [];

  // Strip sensitive host tokens from gate env (SEC-004) while preserving MEMORYBOX_ROLE=executor.
  const buildSafeGateEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (
        /TELEGRAM/i.test(k) ||
        k === 'ORCH_EVENTS_TOKEN' ||
        k === 'ORCH_CONTEXT_TOKEN' ||
        k === 'ORCH_REVIEW_TOKEN' ||
        k === 'MEMORYBOX_TOKEN' ||
        k === 'MEMORYBOX_WRITE_TOKEN' ||
        k === 'MEMORYBOX_ADMIN_TOKEN'
      ) {
        continue;
      }
      env[k] = v;
    }
    env['MEMORYBOX_ROLE'] = 'executor';
    env['PYTHONDONTWRITEBYTECODE'] = '1';
    env['GOCACHE'] = '/tmp/go-build-cache';
    return env;
  };

  const plannedCommandChecks = input.task.acceptance
    .filter((check) => catalog[check.cmd]?.kind === 'command')
    .map((check) => ({ gateId: check.cmd, args: check.args }));

  if (plannedCommandChecks.length > 0) {
    const wsBuildStartMs = Date.now();
    const wsBuild = await ensureWorkspaceDependenciesBuilt({
      worktreePath: input.worktreePath,
      commandChecks: plannedCommandChecks,
      supervisor: input.supervisor,
      env: buildSafeGateEnv(),
    });
    if (wsBuild.ran && !wsBuild.passed) {
      const wsDurationMs = Math.max(0, Date.now() - wsBuildStartMs);
      const wsFp = computeFailureFingerprint(
        'workspace_build',
        wsBuild.exitCode,
        wsBuild.outputRedacted,
      );
      input.repo.recordGateRun({
        runId: input.runId,
        attemptId: input.attemptId,
        executionId: input.makerExecutionId,
        gateId: 'workspace_build',
        status: 'failed',
        exitCode: wsBuild.exitCode,
        durationMs: wsDurationMs,
        configSha: input.baseSha,
        failureFingerprint: wsFp,
        outputRedacted: wsBuild.outputRedacted,
        outboxEnvelope: buildGateOutboxEnvelope({
          repo: input.repo,
          sourceId,
          runId: input.runId,
          fencingToken: input.fencingToken,
          gateId: 'workspace_build',
          executionId: input.makerExecutionId,
          status: 'failed',
          exitCode: wsBuild.exitCode,
          durationMs: wsDurationMs,
          baseSha: input.baseSha,
          failureFingerprint: wsFp,
          summary: wsBuild.outputRedacted.slice(0, 500),
        }),
      });
      return {
        passed: false,
        scopeGuard,
        changes: collected.changes,
        diffHash: collected.diffHash,
        diffRedacted: collected.diffRedacted,
        checks: [
          {
            gateId: 'workspace_build',
            required: true,
            status: 'failed',
            exitCode: wsBuild.exitCode,
            durationMs: wsDurationMs,
            failureFingerprint: wsFp,
            outputRedacted: wsBuild.outputRedacted,
          },
        ],
        primaryFailureFingerprint: wsFp,
        redactedFeedback: `[workspace_build] ${wsBuild.outputRedacted}`,
      };
    }
  }

  for (let i = 0; i < input.task.acceptance.length; i += 1) {
    const check = input.task.acceptance[i]!;
    const def = catalog[check.cmd];
    if (def === undefined) {
      // If a known catalog gate (e.g. `typecheck` or `pnpm` script) is inapplicable to the
      // detected repository stack, do NOT execute pnpm/typecheck; mark it skipped and rely on
      // the fail-closed check below if zero valid required checks execute.
      const knownInDefaultCatalog =
        resolvedRepoGates !== null && DEFAULT_GATE_CATALOG[check.cmd] !== undefined;
      if (knownInDefaultCatalog) {
        const skipMsg = `Gate "${check.cmd}" skipped: not applicable for detected "${detectedStackKind}" repository stack`;
        input.repo.recordGateRun({
          runId: input.runId,
          attemptId: input.attemptId,
          executionId: input.makerExecutionId,
          gateId: check.cmd,
          status: 'skipped',
          exitCode: 0,
          durationMs: 0,
          configSha: input.baseSha,
          failureFingerprint: null,
          outputRedacted: skipMsg,
          outboxEnvelope: buildGateOutboxEnvelope({
            repo: input.repo,
            sourceId,
            runId: input.runId,
            fencingToken: input.fencingToken,
            gateId: check.cmd,
            executionId: input.makerExecutionId,
            status: 'skipped',
            exitCode: 0,
            durationMs: 0,
            baseSha: input.baseSha,
            failureFingerprint: null,
            summary: skipMsg,
          }),
        });
        checks.push({
          gateId: check.cmd,
          required: check.required,
          status: 'skipped',
          exitCode: 0,
          durationMs: 0,
          failureFingerprint: null,
          outputRedacted: skipMsg,
        });
        continue;
      }

      const msg = `Unregistered gate_id "${check.cmd}" rejected at runtime (SEC-005)`;
      const fp = computeFailureFingerprint(check.cmd, 2, msg);
      checks.push({
        gateId: check.cmd,
        required: check.required,
        status: 'errored',
        exitCode: 2,
        durationMs: 0,
        failureFingerprint: fp,
        outputRedacted: msg,
      });
      if (check.required) {
        allRequiredPassed = false;
        executedRequiredChecks += 1;
        primaryFailureFingerprint ??= fp;
        feedbackParts.push(`[${check.cmd}] ${msg}`);
      }
      continue;
    }

    if (check.required) {
      executedRequiredChecks += 1;
    }

    const startMs = Date.now();
    let status: GateStatus;
    let exitCode: number;
    let outputRedacted: string;
    let durationMs: number;

    if (def.kind === 'builtin') {
      const res = await runBuiltinGate(def.builtin, input.worktreePath, check.args ?? {});
      durationMs = Math.max(0, Date.now() - startMs);
      status = res.passed ? 'passed' : 'failed';
      exitCode = res.exitCode;
      outputRedacted = redactText(res.output).redacted;
    } else {
      const cmd = def.buildCommand(check.args);
      const gateArtifactDir = path.join(input.artifactDir, `gate-${i}-${check.cmd}`);
      let gateExecId: string | null = null;

      const safeGateEnv = buildSafeGateEnv();

      const supervised = await input.supervisor.run({
        executable: cmd.executable,
        argv: cmd.argv,
        cwd: input.worktreePath,
        env: safeGateEnv,
        wallTimeoutMs: def.defaultTimeoutMs,
        idleTimeoutMs: def.defaultTimeoutMs,
        artifactDir: gateArtifactDir,
        onSpawned: async (identity) => {
          const execRec = input.repo.recordExecutionSpawned({
            attemptId: input.attemptId,
            runId: input.runId,
            provider: `gate:${check.cmd}`,
            contributedDiff: false,
            billingMode: 'local',
            pid: identity.pid,
            pgid: identity.pgid,
            procStartTime: identity.procStartTime,
          });
          gateExecId = execRec.execution_id;
          if (input.onGateProcessSpawned !== undefined) {
            await input.onGateProcessSpawned(execRec.execution_id);
          }
        },
      });

      durationMs = supervised.durationMs;
      exitCode = supervised.exitCode ?? 1;
      const combined = [supervised.stdoutRedacted, supervised.stderrRedacted]
        .filter((s) => s.trim().length > 0)
        .join('\n');
      outputRedacted =
        combined.length > 0
          ? combined
          : (supervised.spawnError ??
            `Gate "${check.cmd}" exited with ${String(supervised.exitCode)}`);

      if (supervised.exitReason === 'EXITED' && supervised.exitCode === 0) {
        const zeroTestsReason = detectZeroTestsExecuted(
          check.cmd,
          cmd.executable,
          cmd.argv,
          outputRedacted,
        );
        if (zeroTestsReason !== null) {
          status = 'failed';
          exitCode = 5;
          outputRedacted = `${outputRedacted}\n${zeroTestsReason}`;
        } else {
          status = 'passed';
        }
      } else if (
        supervised.exitReason === 'SPAWN_ERROR' ||
        supervised.exitReason === 'TIMEOUT_WALL' ||
        supervised.exitReason === 'TIMEOUT_IDLE'
      ) {
        status = 'errored';
      } else {
        status = 'failed';
      }

      if (gateExecId !== null) {
        input.repo.recordExecutionFinished({
          executionId: gateExecId,
          status:
            supervised.exitReason === 'TIMEOUT_WALL' || supervised.exitReason === 'TIMEOUT_IDLE'
              ? 'TIMED_OUT'
              : supervised.exitReason === 'SPAWN_ERROR'
                ? 'INFRA_FAILURE'
                : 'EXITED',
          exitCode: supervised.exitCode,
          signal: supervised.signal,
          durationMs: supervised.durationMs,
          stdoutPath: supervised.stdoutPath,
          stderrPath: supervised.stderrPath,
          summary: outputRedacted.slice(0, 500),
        });
      }
    }

    const failureFingerprint =
      status === 'passed' ? null : computeFailureFingerprint(check.cmd, exitCode, outputRedacted);

    input.repo.recordGateRun({
      runId: input.runId,
      attemptId: input.attemptId,
      executionId: input.makerExecutionId,
      gateId: check.cmd,
      status,
      exitCode,
      durationMs,
      configSha: input.baseSha,
      failureFingerprint,
      outputRedacted,
      outboxEnvelope: buildGateOutboxEnvelope({
        repo: input.repo,
        sourceId,
        runId: input.runId,
        fencingToken: input.fencingToken,
        gateId: check.cmd,
        executionId: input.makerExecutionId,
        status,
        exitCode,
        durationMs,
        baseSha: input.baseSha,
        failureFingerprint,
        summary: outputRedacted.slice(0, 500),
      }),
    });

    checks.push({
      gateId: check.cmd,
      required: check.required,
      status,
      exitCode,
      durationMs,
      failureFingerprint,
      outputRedacted,
    });

    if (status !== 'passed' && check.required) {
      allRequiredPassed = false;
      primaryFailureFingerprint ??= failureFingerprint;
      feedbackParts.push(`[${check.cmd} exit=${exitCode}]\n${outputRedacted.slice(0, 2000)}`);
    }
  }

  // Fail-closed: if zero required deterministic gates actually ran (for example, all checks
  // were skipped as incompatible with the detected stack), never approve the candidate.
  if (executedRequiredChecks === 0) {
    const noCheckMsg = `No applicable required deterministic gate executed for detected "${detectedStackKind}" repository stack (fail-closed)`;
    const fp = computeFailureFingerprint('stack_gate_guard', 2, noCheckMsg);
    input.repo.recordGateRun({
      runId: input.runId,
      attemptId: input.attemptId,
      executionId: input.makerExecutionId,
      gateId: 'stack_gate_guard',
      status: 'errored',
      exitCode: 2,
      durationMs: 0,
      configSha: input.baseSha,
      failureFingerprint: fp,
      outputRedacted: noCheckMsg,
      outboxEnvelope: buildGateOutboxEnvelope({
        repo: input.repo,
        sourceId,
        runId: input.runId,
        fencingToken: input.fencingToken,
        gateId: 'stack_gate_guard',
        executionId: input.makerExecutionId,
        status: 'errored',
        exitCode: 2,
        durationMs: 0,
        baseSha: input.baseSha,
        failureFingerprint: fp,
        summary: noCheckMsg,
      }),
    });
    checks.push({
      gateId: 'stack_gate_guard',
      required: true,
      status: 'errored',
      exitCode: 2,
      durationMs: 0,
      failureFingerprint: fp,
      outputRedacted: noCheckMsg,
    });
    allRequiredPassed = false;
    primaryFailureFingerprint ??= fp;
    feedbackParts.push(`[stack_gate_guard] ${noCheckMsg}`);
  }

  return {
    passed: allRequiredPassed,
    scopeGuard,
    changes: collected.changes,
    diffHash: collected.diffHash,
    diffRedacted: collected.diffRedacted,
    checks,
    primaryFailureFingerprint,
    redactedFeedback: feedbackParts.join('\n\n'),
  };
}
