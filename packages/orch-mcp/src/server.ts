import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  buildWatchSnapshot,
  formatDoctorReportCli,
  formatMorningDigestCli,
  generateMorningDigest,
  inspectRepoPreflight,
  readConfiguredCheckerProviders,
  recoverOrchestratorState,
  removeDisposableWorktree,
  runOrchDoctor,
  terminateProcessGroup,
  type CouncilService,
  type DoctorCheckResult,
  type DoctorReport,
  type MorningDigestReport,
  type PlanSubmissionService,
  type RepoPreflightReport,
  type RunOrchDoctorOptions,
} from '@memorybox/orch-runtime';
import {
  resolveDefaultOrchestratorHome,
  type OrchestratorRepository,
} from '@memorybox/orch-persistence';
import {
  CANCELLABLE_TASK_RUN_STATES,
  councilSuggestion,
  isActiveTaskRunState,
} from '@memorybox/orch-core';
import {
  factsDigest,
  loadBlackboardPlan,
  policyDigest,
  writeStatusProjection,
} from './blackboard.js';
import { redactText } from '@memorybox/redaction';
import {
  OrchDigestInputSchema,
  OrchDoctorInputSchema,
  PlanDraftInputSchema,
  PlanStatusInputSchema,
  PlanSubmitInputSchema,
  PlanValidateInputSchema,
  ProviderPolicyInputSchema,
  RunTargetInputSchema,
  RunWatchStatusInputSchema,
  CouncilConveneInputSchema,
  CouncilStatusInputSchema,
  CouncilTriggerInputSchema,
  CouncilResolveInputSchema,
} from './schemas.js';

function safeJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) =>
    typeof field === 'string' ? redactText(field).redacted : field,
  );
}

class OrchMcpServer extends McpServer {
  override async connect(transport: Transport): Promise<void> {
    // Also cover SDK-generated validation errors and unknown tool names.
    const send = transport.send.bind(transport);
    transport.send = (message, options) =>
      send(JSON.parse(safeJson(message)) as JSONRPCMessage, options);
    await super.connect(transport);
  }
}

function result(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: safeJson(value) }], isError };
}

export type OrchDoctorExecutor = (
  options: RunOrchDoctorOptions,
) => Promise<DoctorReport> | DoctorReport;

function buildDoctorReportWithRepoPreflight(
  baseReport: DoctorReport,
  repoPreflight: RepoPreflightReport | undefined,
): DoctorReport {
  const checks: DoctorCheckResult[] = [...baseReport.checks];
  if (repoPreflight !== undefined) {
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
                message: `Alterações não commitadas detectadas (${repoPreflight.uncommittedChanges.length} arquivo(s)): ${redactText(repoPreflight.uncommittedChanges.slice(0, 5).join(', ')).redacted}`,
                remediation: 'Faça commit ou revise as alterações locais antes de aprovar o plano.',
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
  const failed = checks.filter((check) => check.status === 'fail');
  const warned = checks.filter((check) => check.status === 'warn');
  return {
    ...baseReport,
    ok: failed.length === 0,
    checks,
    summary:
      failed.length === 0
        ? warned.length === 0
          ? `orch doctor OK (${checks.length}/${checks.length} sondas verdes)`
          : `orch doctor OK com ${warned.length} aviso(s) (${checks.length - warned.length} verdes)`
        : `orch doctor FALHOU (${failed.length} erro(s): ${failed.map((check) => check.id).join(', ')})`,
  };
}

function redactMorningDigestReport(report: MorningDigestReport): MorningDigestReport {
  return {
    ...report,
    plan_id: report.plan_id !== null ? redactText(report.plan_id).redacted : null,
    approved_tasks: report.approved_tasks.map((item) => ({
      ...item,
      plan_id: redactText(item.plan_id).redacted,
      task_id: redactText(item.task_id).redacted,
      target_ref: redactText(item.target_ref).redacted,
      concerns: item.concerns.map((concern) => redactText(concern).redacted),
    })),
    attention_tasks: report.attention_tasks.map((item) => ({
      ...item,
      plan_id: redactText(item.plan_id).redacted,
      task_id: redactText(item.task_id).redacted,
      blocked_reason:
        item.blocked_reason !== null ? redactText(item.blocked_reason).redacted : null,
      last_deny_cause:
        item.last_deny_cause !== null ? redactText(item.last_deny_cause).redacted : null,
    })),
  };
}

export function createOrchMcpServer({
  service,
  repo,
  council,
  councilSnapshot,
  orchestratorHome,
  doctorExecutor,
}: {
  readonly service: PlanSubmissionService;
  readonly repo?: OrchestratorRepository;
  readonly council?: CouncilService;
  readonly councilSnapshot?: (brief: unknown) => Promise<unknown>;
  readonly orchestratorHome?: string;
  readonly doctorExecutor?: OrchDoctorExecutor;
}): McpServer {
  if (process.env.MEMORYBOX_ROLE === 'executor') throw new Error('Executor cannot start orch-mcp');
  const server = new OrchMcpServer({ name: 'orch-mcp', version: '0.1.0' });
  server.registerTool(
    'plan_draft',
    {
      description:
        'Help structure a proposed change from its goal and affected files. Nothing executes at this stage.',
      inputSchema: PlanDraftInputSchema,
    },
    async (input) => result(await service.draft(input)),
  );
  server.registerTool(
    'plan_validate',
    {
      description:
        'Check whether the proposed work is complete, safe, and ready to send for human review.',
      inputSchema: PlanValidateInputSchema,
    },
    async (input) => {
      if (input.spec_id && input.repo_path) {
        const compiled = await loadBlackboardPlan(input.repo_path, input.spec_id);
        return result({
          ...service.validate(compiled.plan),
          spec_id: compiled.specId,
          plan_digest: compiled.planDigest,
          spec_digest: compiled.specDigest,
        });
      }
      return result(service.validate(input.plan));
    },
  );
  server.registerTool(
    'plan_submit',
    {
      description:
        'Send this exact proposal to the user in Telegram for explicit approval. Never approves it automatically.',
      inputSchema: PlanSubmitInputSchema,
    },
    async (input) => {
      const compiled =
        input.spec_id && input.repo_path
          ? await loadBlackboardPlan(input.repo_path, input.spec_id)
          : undefined;
      const plan = compiled?.plan ?? input.plan;
      if (!plan)
        return result({ status: 'REJECTED', message: 'Provide a plan or a spec folder.' }, true);
      const submitted = await service.submitFromMcp(plan, {
        challengeId: input.challenge_id,
        rawEnvelope: input,
        acknowledgeUncommitted: input.acknowledge_uncommitted,
      });
      if (compiled && repo && submitted.status === 'AWAITING_OUT_OF_BAND_APPROVAL') {
        repo.saveApprovedPlanSnapshot({
          challenge_id: submitted.challenge.challenge_id,
          plan_id: submitted.plan_id,
          spec_id: compiled.specId,
          plan_digest: compiled.planDigest,
          spec_digest: compiled.specDigest,
          base_commit: compiled.plan.base_sha,
          facts_digest: factsDigest(compiled.plan),
          policy_digest: policyDigest(repo),
        });
      }
      return result(submitted, submitted.status === 'REJECTED');
    },
  );
  server.registerTool(
    'plan_status',
    {
      description: 'Explain whether a proposal is waiting, approved, running, or finished.',
      inputSchema: PlanStatusInputSchema,
    },
    async (input) => {
      const status = service.getStatus({
        planId: input.plan_id,
        challengeId: input.challenge_id,
        specHash: input.spec_hash,
      });
      if (repo) {
        const planId = status.plan?.plan_id ?? status.approval_challenges[0]?.plan_id;
        const snapshot = planId ? repo.getApprovedPlanSnapshotByPlan(planId) : null;
        if (snapshot) {
          if (status.plan?.repo_path) {
            await writeStatusProjection(
              repo,
              path.join(status.plan.repo_path, '.memorybox', 'specs', snapshot.spec_id),
              snapshot.plan_id,
            );
          }
        }
      }
      return result(status);
    },
  );
  server.registerTool(
    'run_resume',
    {
      description: 'Continue a paused run by atomically placing it back in the daemon queue.',
      inputSchema: RunTargetInputSchema,
    },
    (input) => {
      if (!repo) return result({ message: 'Run control is unavailable.' }, true);
      const runs = input.run_id
        ? [repo.getTaskRun(input.run_id)].filter((run) => run !== null)
        : repo.listTaskRuns(input.plan_id);
      const resumed: string[] = [];
      for (const run of runs) {
        if (run.state !== 'BLOCKED_ON_HUMAN') continue;
        repo.transitionTaskRun({
          runId: run.run_id,
          toState: 'RETRY_QUEUED',
          eventType: 'run.resume_requested',
          eventPayload: { requested_by: 'orch-mcp' },
          updates: { blocked_reason: null, last_deny_cause: null },
        });
        resumed.push(run.run_id);
      }
      return result({ resumed, message: 'Paused runs queued for daemon execution.' });
    },
  );
  server.registerTool(
    'run_cancel',
    {
      description:
        'Cancel a run or plan by terminating active executions, reconciling state, updating durable run state, and pruning disposable worktrees.',
      inputSchema: RunTargetInputSchema,
    },
    async (input) => {
      if (!repo) return result({ message: 'Run control is unavailable.' }, true);
      const runs = input.run_id
        ? [repo.getTaskRun(input.run_id)].filter((run) => run !== null)
        : repo.listTaskRuns(input.plan_id);
      const effectiveHome = orchestratorHome ?? resolveDefaultOrchestratorHome();
      const cancelled: string[] = [];
      let terminatedExecutions = 0;
      let cleanedWorktrees = 0;
      for (const run of runs) {
        let current = repo.getTaskRun(run.run_id);
        if (current === null) continue;
        if (isActiveTaskRunState(current.state)) {
          for (const exec of repo.listSpawnedExecutions(current.run_id)) {
            if (exec.pid !== null) {
              const termRes = await terminateProcessGroup({
                pid: exec.pid,
                pgid: exec.pgid,
                expectedStartTime: exec.proc_start_time,
              });
              if (termRes.existed) {
                terminatedExecutions += 1;
              }
            }
          }
          await recoverOrchestratorState({
            repo,
            orchestratorHome: effectiveHome,
            planId: current.plan_id,
            runId: current.run_id,
          });
          current = repo.getTaskRun(run.run_id);
          if (current === null) continue;
        }
        if (!CANCELLABLE_TASK_RUN_STATES.has(current.state)) continue;
        repo.transitionTaskRun({
          runId: current.run_id,
          toState: 'CANCELLED',
          eventType: 'run.cancelled',
          eventPayload: { requested_by: 'orch-mcp' },
          updates: { completed_at: new Date().toISOString() },
        });
        if (current.worktree_path !== null) {
          const plan = repo.getPlan(current.plan_id);
          if (plan !== null) {
            await removeDisposableWorktree(plan.repo_path, current.worktree_path).catch(
              () => undefined,
            );
            cleanedWorktrees += 1;
          }
        }
        cancelled.push(current.run_id);
      }
      return result({
        cancelled,
        terminated_executions: terminatedExecutions,
        cleaned_worktrees: cleanedWorktrees,
      });
    },
  );
  server.registerTool(
    'run_watch_status',
    {
      description:
        'Show live progress of the current or specified Orchestrator plan (cards, active Maker/Checker, last signal, and whether human action is needed). Read-only.',
      inputSchema: RunWatchStatusInputSchema,
    },
    (input) => {
      if (!repo)
        return result({ message: 'Status do Orquestrador indisponível nesta sessão.' }, true);
      const snapshot = buildWatchSnapshot(repo, { planId: input.plan_id });
      return result({
        ...snapshot,
        summary: input.short ? snapshot.short_line : snapshot.text,
      });
    },
  );
  server.registerTool(
    'orch_doctor',
    {
      description:
        'Run read-only Orchestrator environment diagnostics (binaries, sandbox, credentials, Memory Box socket, and optional repository preflight). Never mutates state or exposes secrets.',
      inputSchema: OrchDoctorInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const effectiveHome = orchestratorHome ?? resolveDefaultOrchestratorHome();
      const executeDoctor = doctorExecutor ?? runOrchDoctor;
      const baseReport = await executeDoctor({
        orchestratorHome: effectiveHome,
        socketPath: input.socket_path,
      });
      const repoPreflight =
        input.repo_path !== undefined
          ? await inspectRepoPreflight(path.resolve(input.repo_path))
          : undefined;
      const fullReport = buildDoctorReportWithRepoPreflight(baseReport, repoPreflight);
      return result({
        ...fullReport,
        ...(input.include_text !== false
          ? { text: redactText(formatDoctorReportCli(fullReport)).redacted }
          : {}),
      });
    },
  );
  server.registerTool(
    'orch_digest',
    {
      description:
        'Generate a read-only Morning Digest summary of Orchestrator runs, decisions, outcomes, and outbox status (optionally filtered by plan_id and since). Never sends Telegram messages or mutates state.',
      inputSchema: OrchDigestInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    (input) => {
      if (!repo) {
        return result({ message: 'Digest do Orquestrador indisponível nesta sessão.' }, true);
      }
      const rawReport = generateMorningDigest(repo, {
        planId: input.plan_id,
        sinceIso: input.since,
      });
      const redactedReport = redactMorningDigestReport(rawReport);
      return result({
        ...redactedReport,
        ...(input.include_text !== false
          ? { text: redactText(formatMorningDigestCli(redactedReport)).redacted }
          : {}),
      });
    },
  );
  server.registerTool(
    'provider_policy_get',
    { description: 'Show provider overrides for the configured worker pools.', inputSchema: {} },
    () =>
      repo
        ? result({
            ...repo.getProviderPolicy(),
            effective_default:
              'The configured daemon worker pools; an empty allowlist means automatic selection.',
            exogeneity:
              'Only eligible providers outside each diff author set can review; the rule is never relaxed.',
          })
        : result({ message: 'Provider policy is unavailable.' }, true),
  );
  server.registerTool(
    'provider_policy_set',
    {
      description: 'Set allowed, excluded and preferred providers for the configured worker pools.',
      inputSchema: ProviderPolicyInputSchema,
    },
    async (input) => {
      if (!repo) return result({ message: 'Provider policy is unavailable.' }, true);
      const configured = new Set(await readConfiguredCheckerProviders(orchestratorHome));
      const requested = new Set(input.allowed_providers);
      const excluded = new Set(input.excluded_providers);
      const eligiblePool = [...configured].filter(
        (provider) => (requested.size === 0 || requested.has(provider)) && !excluded.has(provider),
      );
      if (eligiblePool.length === 0) {
        return result(
          {
            message:
              'This restriction leaves no configured exogenous Checker. Choose from the configured Checker providers or use the automatic default. The exogeneity rule will not be relaxed.',
          },
          true,
        );
      }
      const policy = repo.setProviderPolicy({
        allowedProviders: input.allowed_providers,
        excludedProviders: input.excluded_providers,
        preferredOrder: input.preferred_order,
      });
      return result({
        ...policy,
        warning:
          'For each diff, at least one eligible Checker must be from a provider that did not author it. If the restriction removes every exogenous Checker, the run pauses; this invariant will not be relaxed.',
      });
    },
  );
  server.registerTool(
    'council_evaluate_trigger',
    {
      description:
        'Check whether this decision is consequential enough to suggest an independent discussion. Does not start any review.',
      inputSchema: CouncilTriggerInputSchema,
    },
    (input) => result(councilSuggestion(input)),
  );
  server.registerTool(
    'council_convene',
    {
      description:
        'Ask independent external models to assess a decision after the user explicitly requests the Council. This never approves or executes a plan.',
      inputSchema: CouncilConveneInputSchema,
    },
    async (input) => {
      if (!repo || !council)
        return result({ message: 'O Conselho não está disponível nesta sessão.' }, true);
      const policy = repo.getProviderPolicy();
      const snapshot = councilSnapshot
        ? await councilSnapshot(input.brief)
        : { mode: 'isolated_pre_discussion', facts: [], constraints: input.brief.invariants };
      const outcome = await council.convene({
        brief: input.brief,
        // Snapshot compilation completes before any Council model is invoked; chat history is omitted.
        contextSnapshot: snapshot,
        allowedProviders: policy.allowed_providers,
        excludedProviders: policy.excluded_providers,
        preferredOrder: policy.preferred_order,
      });
      return result(
        {
          ...outcome,
          ...(outcome.synthesis
            ? {
                recommendation: outcome.synthesis.recommendation,
                strongest_objection: outcome.synthesis.strongest_objection,
                proposed_card_diff: outcome.synthesis.proposed_card_diff,
              }
            : {}),
          requires_explicit_confirmation: true,
          applies_to_approved_plan_automatically: false,
        },
        outcome.state === 'WAITING_CAPACITY',
      );
    },
  );
  server.registerTool(
    'council_status',
    {
      description: 'Show the independent assessment and remaining human decision.',
      inputSchema: CouncilStatusInputSchema,
    },
    (input) => {
      if (!council)
        return result({ message: 'O Conselho não está disponível nesta sessão.' }, true);
      const st = council.status(input.session_id);
      return result({
        ...st,
        ...(st.synthesis
          ? {
              recommendation: st.synthesis.recommendation,
              strongest_objection: st.synthesis.strongest_objection,
              proposed_card_diff: st.synthesis.proposed_card_diff,
            }
          : {}),
      });
    },
  );
  server.registerTool(
    'council_resolve',
    {
      description:
        'Record the user-selected Council conclusion after an explicit human choice. It does not approve or execute any Orchestrator plan.',
      inputSchema: CouncilResolveInputSchema,
    },
    (input) => {
      if (!council)
        return result({ message: 'O Conselho não está disponível nesta sessão.' }, true);
      try {
        const resolution = council.resolve({
          sessionId: input.session_id,
          choice: input.choice,
          justification: input.justification,
          memoryBoxRule: input.memorybox_rule
            ? {
                title: input.memorybox_rule.title,
                bodyMd: input.memorybox_rule.body_md,
                relatedPaths: input.memorybox_rule.related_paths,
              }
            : undefined,
        });
        return result({
          ...resolution,
          approved_plan_mutated: false,
          requires_explicit_plan_confirmation: true,
        });
      } catch (error) {
        return result(
          {
            message:
              error instanceof Error ? error.message : 'Não foi possível registrar a decisão.',
          },
          true,
        );
      }
    },
  );
  return server;
}
