import type { CheckerVerdict } from '@memorybox/contracts';
import type { OrchestratorRepository, OutboxStatus } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';

export interface DigestApprovedTaskItem {
  readonly run_id: string;
  readonly plan_id: string;
  readonly task_id: string;
  readonly target_ref: string;
  readonly integrated_commit: string | null;
  readonly checker_verdict: CheckerVerdict | null;
  readonly concerns: readonly string[];
  readonly repair_count: number;
  readonly first_pass_provisional: boolean;
}

export interface DigestAttentionTaskItem {
  readonly run_id: string;
  readonly plan_id: string;
  readonly task_id: string;
  readonly state: string;
  readonly blocked_reason: string | null;
  readonly last_deny_cause: string | null;
}

export interface DigestDecisionSummary {
  readonly total: number;
  readonly open: number;
  readonly approved: number;
  readonly denied: number;
  readonly expired: number;
  readonly human_answered: number;
  readonly deterministic_resolved: number;
}

export interface DigestShadowAuditSummary {
  readonly total: number;
  readonly audited: number;
  readonly agreed: number;
  readonly valid_citations: number;
  readonly abstained: number;
  readonly agreement_rate: number | null;
}

export interface MorningDigestReport {
  readonly generated_at: string;
  readonly plan_id: string | null;
  readonly since_iso: string | null;
  readonly summary: {
    readonly total_runs: number;
    readonly approved: number;
    readonly blocked_on_human: number;
    readonly failed_terminal: number;
    readonly waiting_quota: number;
    readonly in_progress: number;
    readonly queued: number;
    readonly cancelled: number;
    readonly outcomes_recorded: number;
    readonly first_pass_provisional_count: number;
    readonly first_pass_provisional_rate: number | null;
    readonly total_input_tokens: number;
    readonly total_output_tokens: number;
    readonly total_cost_usd: number;
  };
  readonly approved_tasks: readonly DigestApprovedTaskItem[];
  readonly attention_tasks: readonly DigestAttentionTaskItem[];
  readonly decisions: DigestDecisionSummary;
  readonly shadow_audit: DigestShadowAuditSummary;
  readonly outbox: Readonly<Record<OutboxStatus, number>>;
}

export interface GenerateMorningDigestOptions {
  readonly planId?: string;
  readonly sinceIso?: string;
  readonly nowIso?: string;
}

function safeParseStringArray(jsonText: string): string[] {
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function generateMorningDigest(
  repo: OrchestratorRepository,
  options?: GenerateMorningDigestOptions,
): MorningDigestReport {
  const snapshot = repo.getDigestSnapshot({
    planId: options?.planId,
    sinceIso: options?.sinceIso,
  });

  const latestReviewByRun = new Map<
    string,
    { readonly verdict: CheckerVerdict; readonly concerns: readonly string[] }
  >();
  for (const rev of snapshot.reviews) {
    latestReviewByRun.set(rev.run_id, {
      verdict: rev.verdict,
      concerns: safeParseStringArray(rev.concerns_json).map((c) => redactText(c).redacted),
    });
  }

  const outcomeByRun = new Map(snapshot.outcomes.map((o) => [o.run_id, o]));

  let approved = 0;
  let blockedOnHuman = 0;
  let failedTerminal = 0;
  let waitingQuota = 0;
  let inProgress = 0;
  let queued = 0;
  let cancelled = 0;

  const approvedTasks: DigestApprovedTaskItem[] = [];
  const attentionTasks: DigestAttentionTaskItem[] = [];

  for (const run of snapshot.runs) {
    if (run.state === 'APPROVED') {
      approved += 1;
      const review = latestReviewByRun.get(run.run_id);
      const outcome = outcomeByRun.get(run.run_id);
      approvedTasks.push({
        run_id: run.run_id,
        plan_id: run.plan_id,
        task_id: run.task_id,
        target_ref: run.target_ref,
        integrated_commit: run.integrated_commit,
        checker_verdict: review?.verdict ?? outcome?.checker_verdict ?? null,
        concerns: review?.concerns ?? [],
        repair_count: run.repair_attempts_used,
        first_pass_provisional:
          outcome !== undefined
            ? outcome.first_pass_provisional === 1
            : run.repair_attempts_used === 0,
      });
    } else if (run.state === 'BLOCKED_ON_HUMAN') {
      blockedOnHuman += 1;
      attentionTasks.push({
        run_id: run.run_id,
        plan_id: run.plan_id,
        task_id: run.task_id,
        state: run.state,
        blocked_reason:
          run.blocked_reason !== null ? redactText(run.blocked_reason).redacted : null,
        last_deny_cause: run.last_deny_cause,
      });
    } else if (run.state === 'FAILED_TERMINAL') {
      failedTerminal += 1;
      attentionTasks.push({
        run_id: run.run_id,
        plan_id: run.plan_id,
        task_id: run.task_id,
        state: run.state,
        blocked_reason:
          run.blocked_reason !== null ? redactText(run.blocked_reason).redacted : null,
        last_deny_cause: run.last_deny_cause,
      });
    } else if (run.state === 'WAITING_QUOTA' || run.state === 'WAITING_CAPACITY') {
      waitingQuota += 1;
      attentionTasks.push({
        run_id: run.run_id,
        plan_id: run.plan_id,
        task_id: run.task_id,
        state: run.state,
        blocked_reason:
          run.blocked_reason !== null ? redactText(run.blocked_reason).redacted : null,
        last_deny_cause: run.last_deny_cause,
      });
    } else if (run.state === 'QUEUED' || run.state === 'RETRY_QUEUED') {
      queued += 1;
    } else if (run.state === 'CANCELLED') {
      cancelled += 1;
    } else {
      inProgress += 1;
    }
  }

  let firstPassCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;

  for (const outcome of snapshot.outcomes) {
    if (outcome.first_pass_provisional === 1) {
      firstPassCount += 1;
    }
    totalInputTokens += outcome.input_tokens;
    totalOutputTokens += outcome.output_tokens;
    totalCostUsd += outcome.cost_usd;
  }

  if (snapshot.outcomes.length === 0) {
    for (const run of snapshot.runs) {
      totalCostUsd += run.estimated_cost_usd;
    }
  }

  const firstPassRate =
    snapshot.outcomes.length > 0 ? firstPassCount / snapshot.outcomes.length : null;

  let decOpen = 0;
  let decApproved = 0;
  let decDenied = 0;
  let decExpired = 0;
  let decHuman = 0;
  let decDeterministic = 0;

  for (const dec of snapshot.decisions) {
    if (dec.status === 'OPEN') decOpen += 1;
    else if (dec.status === 'APPROVED') decApproved += 1;
    else if (dec.status === 'DENIED') decDenied += 1;
    else if (dec.status === 'EXPIRED') decExpired += 1;

    if (dec.answered_by === 'deterministic_resolver') {
      decDeterministic += 1;
    } else if (dec.answered_by !== null) {
      decHuman += 1;
    }
  }

  let shadowAudited = 0;
  let shadowAgreed = 0;
  let shadowValidCitations = 0;
  let shadowAbstained = 0;
  for (const shd of snapshot.shadowResolutions) {
    if (shd.citations_valid === 1) shadowValidCitations += 1;
    if (shd.abstained === 1) shadowAbstained += 1;
    if (shd.agreed_with_human !== null) {
      shadowAudited += 1;
      if (shd.agreed_with_human === 1) {
        shadowAgreed += 1;
      }
    }
  }

  return {
    generated_at: options?.nowIso ?? new Date().toISOString(),
    plan_id: options?.planId ?? null,
    since_iso: options?.sinceIso ?? null,
    summary: {
      total_runs: snapshot.runs.length,
      approved,
      blocked_on_human: blockedOnHuman,
      failed_terminal: failedTerminal,
      waiting_quota: waitingQuota,
      in_progress: inProgress,
      queued,
      cancelled,
      outcomes_recorded: snapshot.outcomes.length,
      first_pass_provisional_count: firstPassCount,
      first_pass_provisional_rate: firstPassRate,
      total_input_tokens: totalInputTokens,
      total_output_tokens: totalOutputTokens,
      total_cost_usd: Number(totalCostUsd.toFixed(6)),
    },
    approved_tasks: approvedTasks,
    attention_tasks: attentionTasks,
    decisions: {
      total: snapshot.decisions.length,
      open: decOpen,
      approved: decApproved,
      denied: decDenied,
      expired: decExpired,
      human_answered: decHuman,
      deterministic_resolved: decDeterministic,
    },
    shadow_audit: {
      total: snapshot.shadowResolutions.length,
      audited: shadowAudited,
      agreed: shadowAgreed,
      valid_citations: shadowValidCitations,
      abstained: shadowAbstained,
      agreement_rate: shadowAudited > 0 ? shadowAgreed / shadowAudited : null,
    },
    outbox: snapshot.outboxCounts,
  };
}

/**
 * Formats the Morning Digest for CLI output, passing the full text through `@memorybox/redaction`
 * (SEC-008: zero secrets, zero raw code).
 */
export function formatMorningDigestCli(report: MorningDigestReport): string {
  const lines: string[] = [];
  const scopeLabel = report.plan_id !== null ? `plan=${report.plan_id}` : 'all plans';
  lines.push(`=== Morning Digest (${scopeLabel}) ===`);
  lines.push(`Generated: ${report.generated_at}`);

  const fpPct =
    report.summary.first_pass_provisional_rate !== null
      ? `${(report.summary.first_pass_provisional_rate * 100).toFixed(1)}% (${report.summary.first_pass_provisional_count}/${report.summary.outcomes_recorded})`
      : 'n/a';

  lines.push(
    `Runs: total=${report.summary.total_runs} approved=${report.summary.approved} blocked=${report.summary.blocked_on_human} failed=${report.summary.failed_terminal} waiting_quota=${report.summary.waiting_quota} queued=${report.summary.queued}`,
  );
  lines.push(`First-pass provisional: ${fpPct}`);
  lines.push(
    `Usage: tokens=${report.summary.total_input_tokens} in / ${report.summary.total_output_tokens} out | est_cost=$${report.summary.total_cost_usd.toFixed(4)}`,
  );
  lines.push(
    `Decisions: total=${report.decisions.total} open=${report.decisions.open} approved=${report.decisions.approved} (human=${report.decisions.human_answered}, deterministic=${report.decisions.deterministic_resolved}) denied=${report.decisions.denied} expired=${report.decisions.expired}`,
  );
  if (report.shadow_audit.total > 0) {
    const agreePct =
      report.shadow_audit.agreement_rate !== null
        ? `${(report.shadow_audit.agreement_rate * 100).toFixed(1)}% (${report.shadow_audit.agreed}/${report.shadow_audit.audited})`
        : 'pending human audit';
    lines.push(
      `Shadow Architect: total=${report.shadow_audit.total} valid_citations=${report.shadow_audit.valid_citations} agreement=${agreePct}`,
    );
  }
  lines.push(
    `Outbox: sent=${report.outbox.SENT} pending=${report.outbox.PENDING} retryable=${report.outbox.FAILED_RETRYABLE} permanent_fail=${report.outbox.FAILED_PERMANENT}`,
  );

  if (report.approved_tasks.length > 0) {
    lines.push('');
    lines.push('Approved Tasks:');
    for (const item of report.approved_tasks) {
      const sha = item.integrated_commit !== null ? item.integrated_commit.slice(0, 10) : 'n/a';
      const concernSuffix =
        item.concerns.length > 0 ? ` | CONCERNS: ${item.concerns.join('; ')}` : '';
      lines.push(
        `  - ${item.plan_id}/${item.task_id}: ${item.target_ref} @ ${sha} (repairs=${item.repair_count}, first_pass=${String(item.first_pass_provisional)})${concernSuffix}`,
      );
    }
  }

  if (report.attention_tasks.length > 0) {
    lines.push('');
    lines.push('Paused / Failed Tasks:');
    for (const item of report.attention_tasks) {
      const reason = item.blocked_reason ?? item.last_deny_cause ?? 'no details';
      lines.push(`  - ${item.plan_id}/${item.task_id} [${item.state}]: ${reason}`);
    }
  }

  return redactText(lines.join('\n')).redacted;
}
