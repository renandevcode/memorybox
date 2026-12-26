import * as path from 'node:path';
import type { OutboxEventEnvelope } from '@memorybox/contracts';
import { generateUlid } from '@memorybox/orch-core';
import type { OrchestratorRepository } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import {
  isAccessibleGitRepo,
  preserveWorktreeArtifacts,
  removeDisposableWorktree,
  resolveRefSha,
  withRepositoryIntegrationLock,
  type PreservedWorktreeManifest,
} from './git-worktree.js';
import { terminateProcessGroup } from './proc-identity.js';

export interface RecoveredRunReport {
  readonly runId: string;
  readonly previousState: string;
  readonly finalState: 'RETRY_QUEUED' | 'APPROVED' | 'BLOCKED_ON_HUMAN' | 'FAILED_TERMINAL';
  readonly killedExecutions: readonly string[];
  readonly preservedArtifactDir: string | null;
  readonly preservedManifest: PreservedWorktreeManifest | null;
  readonly reconciledIntentId: string | null;
  readonly reconciledIntentOutcome: 'COMMITTED' | 'ABORTED' | 'CONFLICT' | null;
  readonly repairAttemptsUsed: number;
  readonly modelCallsUsed: number;
}

export interface BootRecoveryReport {
  readonly recoveredRuns: readonly RecoveredRunReport[];
}

export interface RecoverOrchestratorStateInput {
  readonly repo: OrchestratorRepository;
  readonly orchestratorHome: string;
  readonly planId?: string;
  readonly runId?: string;
  readonly sourceId?: string;
  readonly killGraceMs?: number;
}

/**
 * Mandatory Boot Recovery (`RECOVERING`, ORCHESTRATOR_SPEC §5):
 * 1. Transitions all active in-flight runs into `RECOVERING` and releases stale leases.
 * 2. Verifies `(pid, pgid, proc_start_time)` of every `SPAWNED` execution and terminates
 *    surviving orphan process groups (`SIGTERM -> 5s -> SIGKILL`).
 * 3. Preserves dirty disposable worktrees (staged + unstaged + untracked + renames) into
 *    recovery artifacts BEFORE any reset.
 * 4. Reconciles open `integration_intents` against the real Git ref:
 *    - ref == candidate_commit -> confirms `APPROVED` + `integration.finished` atomically
 *    - ref == expected_head (or missing when !ref_existed) -> marks `ABORTED` + `RETRY_QUEUED`
 *    - ref diverged -> marks `CONFLICT` + `BLOCKED_ON_HUMAN`
 * 5. Requeues remaining crashed runs WITHOUT consuming `repair_budget` while preserving
 *    already-spent `model_calls_used`.
 */
export async function recoverOrchestratorState(
  input: RecoverOrchestratorStateInput,
): Promise<BootRecoveryReport> {
  const {
    repo,
    orchestratorHome,
    planId,
    runId,
    sourceId = 'orchestrator',
    killGraceMs = 5_000,
  } = input;
  const activeRuns = repo.listActiveTaskRuns(planId, runId);
  const reports: RecoveredRunReport[] = [];

  for (const activeRun of activeRuns) {
    const previousState = activeRun.state;
    const recoveringRun = repo.markRunRecovering(
      activeRun.run_id,
      `boot_recovery_from_${previousState}`,
    );

    // 1. Reconcile any SPAWNED executions for this run
    const spawnedExecs = repo.listSpawnedExecutions(recoveringRun.run_id);
    const killedExecutions: string[] = [];

    for (const exec of spawnedExecs) {
      if (exec.pid !== null) {
        const termResult = await terminateProcessGroup({
          pid: exec.pid,
          pgid: exec.pgid,
          expectedStartTime: exec.proc_start_time,
          graceMs: killGraceMs,
        });
        if (termResult.existed) {
          killedExecutions.push(exec.execution_id);
        }
      }
      repo.recordExecutionFinished({
        executionId: exec.execution_id,
        status: 'RECOVERED',
        summary: 'Execution recovered on orchestrator boot',
      });
    }

    // Mark any RUNNING attempts as RECOVERED (NOT counted against repair_budget!).
    for (const attempt of repo.listAttempts(recoveringRun.run_id)) {
      if (attempt.status === 'RUNNING') {
        repo.finishAttempt({
          attemptId: attempt.attempt_id,
          status: 'RECOVERED',
          countedAgainstRepair: false,
        });
      }
    }

    const plan = repo.getPlan(recoveringRun.plan_id);
    const task = repo.getPlanTask(recoveringRun.plan_id, recoveringRun.task_id);
    const openIntents = repo.listOpenIntegrationIntents(recoveringRun.run_id);

    let finalState: RecoveredRunReport['finalState'] | null = null;
    let reconciledIntentId: string | null = null;
    let reconciledIntentOutcome: RecoveredRunReport['reconciledIntentOutcome'] = null;

    // 2. Preserve dirty disposable worktree artifacts BEFORE any future reset.
    // Isolate missing/corrupt repo or worktree errors so one deleted project (e.g. /tmp/...)
    // never aborts boot recovery or crashes the daemon for unrelated projects.
    let preservedArtifactDir: string | null = null;
    let preservedManifest: PreservedWorktreeManifest | null = null;
    const repoAccessible = plan !== null ? await isAccessibleGitRepo(plan.repo_path) : true;

    if (!repoAccessible && plan !== null) {
      for (const intent of openIntents) {
        repo.updateIntegrationIntentStatus({
          integrationId: intent.integration_id,
          status: 'ABORTED',
          errorDetail: 'Repository unavailable during boot recovery',
        });
        reconciledIntentId = intent.integration_id;
        reconciledIntentOutcome = 'ABORTED';
      }
      repo.transitionTaskRun({
        runId: recoveringRun.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'recovery.repo_unavailable',
        eventPayload: {
          repo_path: redactText(plan.repo_path).redacted,
          worktree_path:
            recoveringRun.worktree_path !== null
              ? redactText(recoveringRun.worktree_path).redacted
              : null,
        },
        updates: {
          blocked_reason: redactText(
            `Repository or worktree unavailable during recovery: ${plan.repo_path}`,
          ).redacted,
        },
      });
      finalState = 'BLOCKED_ON_HUMAN';
    } else if (recoveringRun.worktree_path !== null) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const candidateArtifactDir = path.join(
        orchestratorHome,
        'artifacts',
        recoveringRun.run_id,
        `recovery-${stamp}`,
      );
      try {
        preservedManifest = await preserveWorktreeArtifacts({
          worktreePath: recoveringRun.worktree_path,
          artifactDir: candidateArtifactDir,
          baseSha: recoveringRun.base_sha,
        });
        if (preservedManifest !== null) {
          preservedArtifactDir = candidateArtifactDir;
        }
      } catch {
        // Stale or detached worktree directory when repo still exists: ignore preservation
        // failure so recovery proceeds and ensureDisposableWorktree can cleanly recreate it.
        preservedManifest = null;
      }
    }

    // 3. Reconcile open integration_intents against real Git ref
    if (finalState === null && openIntents.length > 0 && plan !== null) {
      try {
        await withRepositoryIntegrationLock(plan.repo_path, async () => {
          // Inspect the latest open intent
          const intent = openIntents[openIntents.length - 1]!;
          reconciledIntentId = intent.integration_id;
          const actualRefSha = await resolveRefSha(plan.repo_path, intent.target_ref);

          if (actualRefSha === intent.candidate_commit) {
            // Git update-ref already succeeded before the crash -> confirm APPROVED without duplicate commit!
            const stream = `run:${recoveringRun.run_id}`;
            const seq = repo.peekNextStreamSeq(stream);
            const outboxEnvelope: OutboxEventEnvelope = {
              schema_version: 1,
              event_id: generateUlid(),
              source_id: sourceId,
              stream,
              seq,
              epoch: null,
              occurred_at: new Date().toISOString(),
              fencing_token: intent.fencing_token,
              provenance: {
                origin: 'system',
                integrity: 'verified',
                taint: 'clean',
                review: 'unreviewed',
                channel: 'uds_orchestrator',
              },
              event_type: 'integration.finished',
              payload: {
                integration_id: intent.integration_id,
                expected_head: intent.expected_head,
                candidate_commit: intent.candidate_commit,
                target_ref: intent.target_ref,
                status: 'integrated',
              },
            };
            repo.commitIntegrationAndApprove({
              integrationId: intent.integration_id,
              runId: recoveringRun.run_id,
              candidateCommit: intent.candidate_commit,
              outboxEnvelope,
            });
            if (recoveringRun.worktree_path !== null) {
              await removeDisposableWorktree(plan.repo_path, recoveringRun.worktree_path).catch(
                () => undefined,
              );
            }
            reconciledIntentOutcome = 'COMMITTED';
            finalState = 'APPROVED';
          } else {
            const refUnchanged =
              (intent.ref_existed === 0 && actualRefSha === null) ||
              (intent.ref_existed === 1 && actualRefSha === intent.expected_head);

            if (refUnchanged) {
              repo.updateIntegrationIntentStatus({
                integrationId: intent.integration_id,
                status: 'ABORTED',
                errorDetail: 'Crash occurred before git update-ref; safe to retry integration',
              });
              reconciledIntentOutcome = 'ABORTED';
              // Fall through to requeue without consuming repair_budget
            } else {
              repo.updateIntegrationIntentStatus({
                integrationId: intent.integration_id,
                status: 'CONFLICT',
                errorDetail: `Target ref "${intent.target_ref}" diverged: expected ${intent.ref_existed === 1 ? intent.expected_head : '<absent>'}, actual ${actualRefSha ?? '<absent>'}`,
              });
              repo.transitionTaskRun({
                runId: recoveringRun.run_id,
                toState: 'BLOCKED_ON_HUMAN',
                eventType: 'recovery.integration_conflict',
                eventPayload: {
                  integration_id: intent.integration_id,
                  target_ref: intent.target_ref,
                  expected_head: intent.expected_head,
                  actual_ref_sha: actualRefSha,
                },
                updates: {
                  blocked_reason: `Integration ref "${intent.target_ref}" diverged during crash recovery (actual=${actualRefSha ?? 'absent'})`,
                },
              });
              reconciledIntentOutcome = 'CONFLICT';
              finalState = 'BLOCKED_ON_HUMAN';
            }
          }

          // Abort any older superseded intents on the same run
          for (const older of openIntents.slice(0, -1)) {
            repo.updateIntegrationIntentStatus({
              integrationId: older.integration_id,
              status: 'ABORTED',
              errorDetail: 'Superseded during boot recovery',
            });
          }
        });
      } catch (err) {
        const reason = redactText(
          `Repository or worktree unavailable during recovery: ${err instanceof Error ? err.message : String(err)}`,
        ).redacted;
        for (const intent of openIntents) {
          repo.updateIntegrationIntentStatus({
            integrationId: intent.integration_id,
            status: 'ABORTED',
            errorDetail: reason.slice(0, 500),
          });
          reconciledIntentId = intent.integration_id;
          reconciledIntentOutcome = 'ABORTED';
        }
        repo.transitionTaskRun({
          runId: recoveringRun.run_id,
          toState: 'BLOCKED_ON_HUMAN',
          eventType: 'recovery.repo_unavailable',
          eventPayload: { error: reason.slice(0, 500) },
          updates: { blocked_reason: reason.slice(0, 500) },
        });
        finalState = 'BLOCKED_ON_HUMAN';
      }
    }

    // 4. Requeue crashed runs without consuming repair_budget (while enforcing model_budget!)
    if (finalState === null) {
      if (recoveringRun.model_calls_used >= task.max_model_calls) {
        repo.transitionTaskRun({
          runId: recoveringRun.run_id,
          toState: 'BLOCKED_ON_HUMAN',
          eventType: 'recovery.model_budget_exhausted',
          eventPayload: {
            model_calls_used: recoveringRun.model_calls_used,
            max_model_calls: task.max_model_calls,
          },
          updates: {
            blocked_reason: `Model budget exhausted across crashes (${recoveringRun.model_calls_used}/${task.max_model_calls})`,
          },
        });
        finalState = 'BLOCKED_ON_HUMAN';
      } else {
        repo.transitionTaskRun({
          runId: recoveringRun.run_id,
          toState: 'RETRY_QUEUED',
          eventType: 'recovery.requeued',
          eventPayload: {
            previous_state: previousState,
            killed_executions: killedExecutions,
            preserved_artifact_dir: preservedArtifactDir,
            repair_attempts_used: recoveringRun.repair_attempts_used,
            model_calls_used: recoveringRun.model_calls_used,
          },
        });
        finalState = 'RETRY_QUEUED';
      }
    }

    const refreshed = repo.getTaskRun(recoveringRun.run_id);
    reports.push({
      runId: recoveringRun.run_id,
      previousState,
      finalState,
      killedExecutions,
      preservedArtifactDir,
      preservedManifest,
      reconciledIntentId,
      reconciledIntentOutcome,
      repairAttemptsUsed: refreshed?.repair_attempts_used ?? recoveringRun.repair_attempts_used,
      modelCallsUsed: refreshed?.model_calls_used ?? recoveringRun.model_calls_used,
    });
  }

  return { recoveredRuns: reports };
}
